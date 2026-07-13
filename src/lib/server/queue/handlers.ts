import pLimit from "p-limit";
import type { Job, WikiOutline } from "$lib/types.js";
import { CodexSandboxError } from "../ai/codex-cli.js";
import {
	type GenerationUsage,
	generateOutline,
	generatePage,
	generatePageUpdate,
} from "../ai/generator.js";
import { normalizeOutline } from "../ai/outline-normalizer.js";
import { preflightAgenticSandbox } from "../ai/sandbox-preflight.js";
import { calculateCost, getEffectiveConfig, resolveGenerationModel } from "../config.js";
import {
	deleteDocumentsByPaths,
	getDocumentsWithHashByRepo,
	getRepoFilePaths,
	insertDocument,
} from "../db/documents.js";
import { type JobTokenTotals, updateJobParams, updateJobWikiId } from "../db/jobs.js";
import { createRepo, getRepo, updateRepo } from "../db/repos.js";
import { getAllSettings } from "../db/settings.js";
import {
	createWiki,
	createWikiPage,
	getWikiById,
	getWikiByRepo,
	getWikiPages,
	updateWiki,
	updateWikiPage,
} from "../db/wikis.js";
import { log } from "../logger.js";
import {
	cloneRepo,
	getDefaultBranch,
	getDiffSinceCommit,
	parseRepoInput,
	prepareLocalRepo,
} from "../pipeline/git.js";
import { buildFileTree, scanRepository } from "../pipeline/scanner.js";
import { JobCancelledError, throwIfCancelled, withGenerationRetry } from "./retry.js";
import {
	formatWikiValidationIssues,
	getInvalidCompletedPageErrors,
	validateWikiPages,
} from "./wiki-validation.js";

type ProgressFn = (progress: number, message: string) => void;

// Same shape as the jobs-table totals on purpose: the worker passes these
// straight to completeJobWithTokens.
export type GenerationTotals = JobTokenTotals;

export function createGenerationTotals(): GenerationTotals {
	return { promptTokens: 0, completionTokens: 0, cost: 0 };
}

function throwIfWikiValidationIssues(args: {
	wikiId: number;
	pages: ReturnType<typeof getWikiPages>;
	outline?: WikiOutline;
	scopePageDbIds?: ReadonlySet<number>;
	totalPages: number;
	action: string;
	durationMs?: number;
}): void {
	const issues = validateWikiPages({
		pages: args.pages,
		outline: args.outline,
		scopePageDbIds: args.scopePageDbIds,
	});
	if (issues.length === 0) return;

	const wikiUpdate: Parameters<typeof updateWiki>[1] = { status: "failed" };
	if (args.durationMs !== undefined) {
		wikiUpdate.generation_duration_ms = args.durationMs;
	}
	updateWiki(args.wikiId, wikiUpdate);

	throw new Error(formatWikiValidationIssues(issues, args.totalPages, args.action));
}

function completeWikiIfValid(
	wikiId: number,
	outline: WikiOutline,
	pages: ReturnType<typeof getWikiPages> = getWikiPages(wikiId),
): void {
	const issues = validateWikiPages({ pages, outline });
	for (const [pageId, error] of getInvalidCompletedPageErrors(issues)) {
		const page = pages.find((candidate) => candidate.page_id === pageId);
		if (page?.status === "completed") {
			updateWikiPage(page.id, { status: "failed", error_message: error });
		}
	}
	const isValid = pages.length > 0 && issues.length === 0;
	updateWiki(wikiId, { status: isValid ? "completed" : "failed" });
}

function accumulateUsage(totals: GenerationTotals, usage: GenerationUsage): void {
	totals.promptTokens += usage.promptTokens;
	totals.completionTokens += usage.completionTokens;
	// Prefer the CLI-reported cost: it prices cache creation/reads correctly,
	// which the token-rate estimate cannot fully reconstruct.
	totals.cost +=
		usage.costUsd ??
		calculateCost(usage.modelId, usage.promptTokens, usage.completionTokens, usage.cachedTokens);
}

function accumulateAttachedUsage(totals: GenerationTotals, error: unknown): void {
	const usage = (error as { usage?: GenerationUsage } | null | undefined)?.usage;
	if (usage) accumulateUsage(totals, usage);
}

async function runSandboxPreflight(
	modelId: string,
	signal: AbortSignal | undefined,
	totals: GenerationTotals,
): Promise<void> {
	try {
		const usage = await preflightAgenticSandbox(modelId, signal);
		if (usage) accumulateUsage(totals, usage);
	} catch (error) {
		accumulateAttachedUsage(totals, error);
		throw error;
	}
}

function createPageUsageTracker(jobTotals: GenerationTotals): {
	totals: GenerationTotals;
	lastUsage: () => GenerationUsage | undefined;
	record: (usage: GenerationUsage) => void;
} {
	const totals = createGenerationTotals();
	let lastUsage: GenerationUsage | undefined;
	return {
		totals,
		lastUsage: () => lastUsage,
		record: (usage) => {
			accumulateUsage(jobTotals, usage);
			accumulateUsage(totals, usage);
			lastUsage = usage;
		},
	};
}

// Marks the failed page row with whatever usage the failed attempts accrued,
// then converts the error into control flow: sandbox breakage aborts the
// whole job (every remaining page would fail identically — onSandboxFailure
// tells the caller to skip queued siblings), cancellation rethrows so the job
// fails as "Job cancelled" even when this was the last in-flight page
// (siblings would otherwise all settle and validation would report a
// misleading page-failure message), and anything else is swallowed so
// sibling pages keep generating.
function recordPageFailure(args: {
	error: unknown;
	logger: typeof log.generation;
	action: "generation" | "update";
	pageTitle: string;
	pageDbId: number;
	startTime: number;
	pageUsage: ReturnType<typeof createPageUsageTracker>;
	onSandboxFailure: () => void;
}): void {
	const msg = args.error instanceof Error ? args.error.message : String(args.error);
	args.logger.error({ page: args.pageTitle, err: msg }, `page ${args.action} failed`);
	const failureUpdate: Parameters<typeof updateWikiPage>[1] = {
		status: "failed",
		error_message: msg,
		generation_time_ms: Date.now() - args.startTime,
	};
	const failedUsage = args.pageUsage.lastUsage();
	if (failedUsage) {
		failureUpdate.prompt_tokens = args.pageUsage.totals.promptTokens;
		failureUpdate.completion_tokens = args.pageUsage.totals.completionTokens;
		failureUpdate.model = failedUsage.modelId;
	}
	updateWikiPage(args.pageDbId, failureUpdate);
	if (args.error instanceof CodexSandboxError) {
		args.onSandboxFailure();
		throw args.error;
	}
	if (args.error instanceof JobCancelledError) {
		throw args.error;
	}
}

function throwFirstRejected(results: readonly PromiseSettledResult<unknown>[]): void {
	const rejection = results.find(
		(result): result is PromiseRejectedResult => result.status === "rejected",
	);
	if (rejection) throw rejection.reason;
}

export async function handleFullGeneration(
	job: Job,
	progress: ProgressFn,
	signal?: AbortSignal,
	totals: GenerationTotals = createGenerationTotals(),
): Promise<GenerationTotals> {
	const params = (job.params ? JSON.parse(job.params) : {}) as Record<string, unknown>;
	const repoUrl = params.repoUrl as string;
	if (!repoUrl) throw new Error("Missing repoUrl in job params");

	const isLocal = params.isLocal === true;
	const localPath = params.localPath as string | undefined;

	const parsed = parseRepoInput(repoUrl);
	const generationStart = Date.now();

	const effective = getEffectiveConfig(getAllSettings());
	const generationModel = resolveGenerationModel(
		typeof params.generationModel === "string" ? params.generationModel : effective.generationModel,
	);
	// Persist the resolved generation model in job params
	updateJobParams(job.id, { ...params, generationModel });

	log.generation.info(
		{ repo: `${parsed.owner}/${parsed.name}`, model: generationModel },
		"starting full generation",
	);

	// Phase A: Clone or prepare local repo
	progress(2, `${isLocal ? "Preparing" : "Cloning"} ${parsed.owner}/${parsed.name}...`);
	const repo = createRepo({
		owner: parsed.owner,
		name: parsed.name,
		url: parsed.url,
	});
	let clonePath: string;
	let commitSha: string | null;

	if (isLocal && localPath) {
		const local = prepareLocalRepo(localPath);
		clonePath = local.clonePath;
		commitSha = local.commitSha;
	} else {
		const cloned = cloneRepo(parsed.owner, parsed.name);
		clonePath = cloned.clonePath;
		commitSha = cloned.commitSha;
	}

	const defaultBranch = isLocal ? "main" : getDefaultBranch(clonePath);
	const sourceType = isLocal ? "local" : "github";

	const skipDataPrep = commitSha != null && repo.last_commit_sha === commitSha;

	log.generation.info({ clonePath, commitSha: commitSha ?? "unknown" }, "clone ready");

	// Fail in seconds if the runtime can't do sandboxed reads, instead of
	// paying for an outline plus N pages that would all fail validation.
	throwIfCancelled(signal);
	progress(3, "Verifying agent sandbox...");
	await runSandboxPreflight(generationModel, signal, totals);
	throwIfCancelled(signal);

	progress(
		3,
		skipDataPrep ? "Repository unchanged — reusing existing data" : "Scanning repository files...",
	);
	const files = scanRepository(clonePath);
	log.generation.info({ fileCount: files.length }, "scanned files");

	if (skipDataPrep) {
		updateRepo(repo.id, {
			clone_path: clonePath,
			default_branch: defaultBranch,
		});
		progress(8, "Reusing existing data");
	} else {
		updateRepo(repo.id, {
			clone_path: clonePath,
			last_commit_sha: commitSha,
			default_branch: defaultBranch,
		});

		const existingDocHashes = getDocumentsWithHashByRepo(repo.id);

		progress(5, `Storing ${files.length} files...`);
		for (const file of files) {
			const existing = existingDocHashes.get(file.filePath);
			if (existing && existing.content_hash === file.contentHash) {
				continue;
			}

			insertDocument({
				repo_id: repo.id,
				file_path: file.filePath,
				content_hash: file.contentHash,
			});
		}
	}

	// Phase C: Generate wiki
	progress(10, "Generating wiki outline...");

	const fileTree = buildFileTree(files);
	const readme = files.find(
		(f) => f.filePath.toLowerCase() === "readme.md" || f.filePath.toLowerCase() === "readme",
	);
	const languages = [...new Set(files.filter((f) => f.language).map((f) => f.language!))];

	// Outline output is stochastic like page output — a validation or parse
	// failure gets one fresh attempt instead of failing the whole job. Every
	// attempt's spend lands in totals, including failed ones.
	throwIfCancelled(signal);
	const { outline: rawOutline } = await withGenerationRetry(
		"wiki outline",
		signal,
		() =>
			generateOutline({
				repoName: `${parsed.owner}/${parsed.name}`,
				fileTree,
				readme: readme?.content || null,
				fileCount: files.length,
				languages,
				modelId: generationModel,
				signal,
			}),
		{ onAttemptUsage: (usage) => accumulateUsage(totals, usage) },
	);
	throwIfCancelled(signal);

	// Deterministic post-processing guards against model drift: dedupe
	// filePaths, drop hallucinated paths, inject entrypoints into code-starved
	// overviews, and clamp diagram suggestions.
	const outline = normalizeOutline(rawOutline, {
		files: files.map((f) => ({ filePath: f.filePath, language: f.language })),
	});

	log.generation.info(
		{
			sections: outline.sections.length,
			pages: outline.sections.reduce((n, s) => n + s.pages.length, 0),
		},
		"outline generated",
	);

	const wiki = createWiki({
		repo_id: repo.id,
		title: outline.title,
		description: outline.description,
		structure: JSON.stringify({
			title: outline.title,
			description: outline.description,
			sections: outline.sections.map((s) => ({
				id: s.id,
				title: s.title,
				pages: s.pages.map((p) => ({
					id: p.id,
					title: p.title,
					description: p.description,
					filePaths: p.filePaths,
					diagrams: p.diagrams,
				})),
			})),
		}),
		model: generationModel,
		source_type: sourceType,
	});

	updateJobWikiId(job.id, wiki.id);

	let sortOrder = 0;
	for (const section of outline.sections) {
		for (const page of section.pages) {
			createWikiPage({
				wiki_id: wiki.id,
				page_id: page.id,
				title: page.title,
				parent_id: section.id,
				sort_order: sortOrder++,
				file_paths: JSON.stringify(page.filePaths || []),
			});
		}
	}

	const wikiPagesAll = getWikiPages(wiki.id);
	const wikiPageMap = new Map(wikiPagesAll.map((wp) => [wp.page_id, wp]));

	const allPages = outline.sections.flatMap((s) =>
		s.pages.map((p) => ({ page: p, sectionTitle: s.title })),
	);
	const totalPages = allPages.length;
	let completedCount = 0;

	log.generation.info(
		{ concurrency: effective.parallelPageLimit, pages: totalPages },
		"generating pages",
	);
	const limit = pLimit(effective.parallelPageLimit);
	const repoFilePaths = files.map((f) => f.filePath);
	// A broken sandbox fails every page identically; once one page proves it,
	// skip the queued siblings instead of spawning more doomed CLI runs.
	let sandboxFailed = false;

	const generationResults = await Promise.allSettled(
		allPages.map(({ page, sectionTitle }) =>
			limit(async () => {
				throwIfCancelled(signal);
				if (sandboxFailed) return;

				const wikiPage = wikiPageMap.get(page.id);
				if (!wikiPage) return;

				updateWikiPage(wikiPage.id, { status: "generating" });

				const startTime = Date.now();
				const pageUsage = createPageUsageTracker(totals);
				try {
					const { content, diagrams, usage } = await withGenerationRetry(
						page.title,
						signal,
						() =>
							generatePage({
								repoName: `${parsed.owner}/${parsed.name}`,
								repoUrl: parsed.url,
								defaultBranch,
								repoFiles: repoFilePaths,
								page,
								sectionTitle,
								outline,
								generationModel,
								clonePath,
								commitSha,
								signal,
							}),
						{ onAttemptUsage: pageUsage.record },
					);

					const generationTimeMs = Date.now() - startTime;

					updateWikiPage(wikiPage.id, {
						content,
						diagrams: JSON.stringify(diagrams),
						status: "completed",
						prompt_tokens: pageUsage.totals.promptTokens,
						completion_tokens: pageUsage.totals.completionTokens,
						model: usage.modelId,
						generation_time_ms: generationTimeMs,
					});
				} catch (error) {
					recordPageFailure({
						error,
						logger: log.generation,
						action: "generation",
						pageTitle: page.title,
						pageDbId: wikiPage.id,
						startTime,
						pageUsage,
						onSandboxFailure: () => {
							sandboxFailed = true;
						},
					});
				}

				completedCount++;
				const pct = 15 + Math.floor((completedCount / totalPages) * 80);
				progress(pct, `Generated ${completedCount}/${totalPages} pages`);
				log.generation.info({ completed: completedCount, total: totalPages }, "progress");
			}),
		),
	);
	throwFirstRejected(generationResults);

	const generationDurationMs = Date.now() - generationStart;
	throwIfWikiValidationIssues({
		wikiId: wiki.id,
		pages: getWikiPages(wiki.id),
		outline,
		totalPages,
		action: "generation",
		durationMs: generationDurationMs,
	});

	updateWiki(wiki.id, { status: "completed", generation_duration_ms: generationDurationMs });
	progress(95, "Wiki generation complete!");

	log.generation.info(
		{
			pages: totalPages,
			durationMs: generationDurationMs,
			promptTokens: totals.promptTokens,
			completionTokens: totals.completionTokens,
			costUsd: totals.cost,
		},
		"generation complete",
	);

	return totals;
}

export async function handleSync(
	job: Job,
	progress: ProgressFn,
	signal?: AbortSignal,
	totals: GenerationTotals = createGenerationTotals(),
): Promise<GenerationTotals> {
	const params = (job.params ? JSON.parse(job.params) : {}) as Record<string, unknown>;
	const owner = params.owner as string;
	const repoName = params.repo as string;
	const effective = getEffectiveConfig(getAllSettings());
	const generationModel = resolveGenerationModel(
		typeof params.generationModel === "string" ? params.generationModel : effective.generationModel,
	);
	updateJobParams(job.id, { ...params, generationModel });

	if (!owner || !repoName) {
		throw new Error("Missing required params: owner, repo");
	}

	const repo = getRepo(job.repo_id!);
	if (!repo) throw new Error("Repo not found");

	const wiki = getWikiByRepo(repo.id);
	if (!wiki) throw new Error("No wiki found for this repo");

	// Link job to the wiki so per-version stats resolve correctly
	updateJobWikiId(job.id, wiki.id);

	if (!repo.last_commit_sha) {
		throw new Error("Repo has no last_commit_sha — regenerate the wiki first");
	}

	progress(10, "Pulling latest code...");
	const { clonePath, commitSha } = cloneRepo(owner, repoName);

	if (commitSha === repo.last_commit_sha) {
		progress(100, "Already up to date — no new commits");
		return totals;
	}

	progress(20, `Diffing ${repo.last_commit_sha.slice(0, 7)}..${commitSha.slice(0, 7)}...`);
	const diffResult = getDiffSinceCommit(clonePath, repo.last_commit_sha);

	const changedFiles = diffResult.files.map((f) => f.path);
	if (changedFiles.length === 0) {
		updateRepo(repo.id, { clone_path: clonePath, last_commit_sha: commitSha });
		progress(100, "No files changed");
		return totals;
	}

	const shortSha = repo.last_commit_sha.slice(0, 7);
	const changeTitle = `Sync: ${diffResult.commitCount} commit${diffResult.commitCount === 1 ? "" : "s"} since ${shortSha}`;

	await rescanChangedFiles(repo.id, clonePath, changedFiles, progress);

	const wikiOutline = JSON.parse(wiki.structure) as WikiOutline;
	const { buildOutlineSummaryWithLinks } = await import("../ai/generator.js");
	const outlineSummary = buildOutlineSummaryWithLinks(wikiOutline, `${owner}/${repoName}`);

	// Include commit messages so the update prompt has semantic context about what changed
	const fileSummary = `${changedFiles.length} files changed across ${diffResult.commitCount} commits`;
	const changeDescription = diffResult.commitLog
		? `${fileSummary}\n\nRecent commits:\n${diffResult.commitLog}`
		: fileSummary;

	const result = await updateAffectedPages(
		clonePath,
		wiki,
		changedFiles,
		changeTitle,
		changeDescription,
		diffResult.diff,
		`${owner}/${repoName}`,
		repo.url,
		repo.default_branch,
		commitSha,
		getRepoFilePaths(repo.id),
		wikiOutline,
		outlineSummary,
		generationModel,
		effective.parallelPageLimit,
		totals,
		progress,
		signal,
	);

	updateRepo(repo.id, { clone_path: clonePath, last_commit_sha: commitSha });

	return result;
}

async function rescanChangedFiles(
	repoId: number,
	clonePath: string,
	changedFiles: string[],
	progress: ProgressFn,
): Promise<void> {
	progress(30, `Re-scanning ${changedFiles.length} changed files...`);
	deleteDocumentsByPaths(repoId, changedFiles);

	const { scanRepository: scan } = await import("../pipeline/scanner.js");
	const allFiles = scan(clonePath);
	const changedSet = new Set(changedFiles);
	const changedScanned = allFiles.filter((f) => changedSet.has(f.filePath));

	for (const file of changedScanned) {
		insertDocument({
			repo_id: repoId,
			file_path: file.filePath,
			content_hash: file.contentHash,
		});
	}
}

async function updateAffectedPages(
	clonePath: string,
	wiki: { id: number },
	changedFiles: string[],
	title: string,
	body: string,
	diff: string,
	repoName: string,
	repoUrl: string,
	defaultBranch: string,
	commitSha: string | null,
	repoFiles: readonly string[],
	wikiOutline: WikiOutline,
	outlineSummary: string,
	generationModel: string,
	parallelPageLimit: number,
	totals: {
		promptTokens: number;
		completionTokens: number;
		cost: number;
	},
	progress: ProgressFn,
	signal?: AbortSignal,
): Promise<typeof totals> {
	progress(60, "Identifying affected wiki pages...");
	const wikiPages = getWikiPages(wiki.id);

	const changedSet = new Set(changedFiles);
	const allAffected = wikiPages.filter((wp) => {
		if (!wp.file_paths) return false;
		const pagePaths = JSON.parse(wp.file_paths) as string[];
		return pagePaths.some((p) => changedSet.has(p));
	});

	if (allAffected.length === 0) {
		progress(100, "No wiki pages affected");
		return totals;
	}

	// An affected page without stored content (it failed before ever
	// completing) has nothing to update — only resume can regenerate it. It
	// must stay out of this run's scope entirely: marking it 'generating' and
	// then skipping it would wedge that status and fail scoped validation.
	const updatablePages = allAffected.filter((page) => page.content);
	if (updatablePages.length < allAffected.length) {
		log.generation.warn(
			{ skipped: allAffected.length - updatablePages.length },
			"affected pages without stored content skipped; resume regenerates them",
		);
	}
	if (updatablePages.length === 0) {
		// Nothing this sync can do — still re-derive the wiki status so the
		// contentless pages keep it failed/resumable rather than stale-completed.
		completeWikiIfValid(wiki.id, wikiOutline);
		progress(95, "Update complete!");
		return totals;
	}

	// Mark the wiki in-flight so a mid-sync crash or cancel downgrades it to
	// failed (resumable) via the worker, instead of leaving a stale 'completed'
	// wiki with half-updated pages.
	updateWiki(wiki.id, { status: "generating" });
	for (const page of updatablePages) {
		updateWikiPage(page.id, { status: "generating", error_message: null });
	}

	throwIfCancelled(signal);
	progress(62, "Verifying agent sandbox...");
	await runSandboxPreflight(generationModel, signal, totals);
	throwIfCancelled(signal);

	const totalAffected = updatablePages.length;
	const affectedPageIds = new Set(updatablePages.map((page) => page.id));
	let completedCount = 0;
	log.generation.info(
		{ concurrency: parallelPageLimit, pages: totalAffected, model: generationModel },
		"updating pages",
	);
	const limit = pLimit(parallelPageLimit);
	// A broken sandbox fails every page identically; once one page proves it,
	// skip the queued siblings instead of spawning more doomed CLI runs.
	let sandboxFailed = false;

	const updateResults = await Promise.allSettled(
		updatablePages.map((page) =>
			limit(async () => {
				throwIfCancelled(signal);
				if (sandboxFailed) return;

				// The filter above guarantees content; this narrows the type.
				const currentPageContent = page.content;
				if (!currentPageContent) {
					completedCount++;
					return;
				}

				const filePaths = page.file_paths ? (JSON.parse(page.file_paths) as string[]) : [];

				const startTime = Date.now();
				const pageUsage = createPageUsageTracker(totals);
				try {
					const {
						content: updatedContent,
						diagrams: updatedDiagrams,
						usage,
					} = await withGenerationRetry(
						page.title,
						signal,
						() =>
							generatePageUpdate({
								repoName,
								repoUrl,
								defaultBranch,
								repoFiles,
								changeTitle: title,
								changeDescription: body,
								changeDiff: diff,
								currentPageContent,
								pageTitle: page.title,
								filePaths,
								outline: outlineSummary,
								generationModel,
								clonePath,
								commitSha,
								signal,
							}),
						{ onAttemptUsage: pageUsage.record },
					);

					const generationTimeMs = Date.now() - startTime;

					// Always update page metadata (model, tokens, time, status) even
					// when the LLM returns no content changes — so stats stay accurate
					// for the current generation run.
					const pageUpdate: Parameters<typeof updateWikiPage>[1] = {
						model: usage.modelId,
						prompt_tokens: pageUsage.totals.promptTokens,
						completion_tokens: pageUsage.totals.completionTokens,
						generation_time_ms: generationTimeMs,
						status: "completed" as const,
						error_message: null,
					};

					if (updatedContent) {
						pageUpdate.content = updatedContent;
						pageUpdate.diagrams = JSON.stringify(updatedDiagrams);
					}

					updateWikiPage(page.id, pageUpdate);
				} catch (error) {
					recordPageFailure({
						error,
						logger: log.generation,
						action: "update",
						pageTitle: page.title,
						pageDbId: page.id,
						startTime,
						pageUsage,
						onSandboxFailure: () => {
							sandboxFailed = true;
						},
					});
				}

				completedCount++;
				const pct = 65 + Math.floor((completedCount / totalAffected) * 30);
				progress(pct, `Updated ${completedCount}/${totalAffected} pages`);
			}),
		),
	);
	throwFirstRejected(updateResults);

	const pagesAfterUpdate = getWikiPages(wiki.id);
	throwIfWikiValidationIssues({
		wikiId: wiki.id,
		pages: pagesAfterUpdate,
		scopePageDbIds: affectedPageIds,
		totalPages: totalAffected,
		action: "update",
	});

	// Scoped validation decides whether this update job succeeded. Completion is
	// stricter: every outlined page must exist and pass full stored-page checks.
	completeWikiIfValid(wiki.id, wikiOutline, pagesAfterUpdate);
	progress(95, "Update complete!");

	return totals;
}

export async function handleResumeGeneration(
	job: Job,
	progress: ProgressFn,
	signal?: AbortSignal,
	totals: GenerationTotals = createGenerationTotals(),
): Promise<GenerationTotals> {
	const params = (job.params ? JSON.parse(job.params) : {}) as Record<string, unknown>;
	const wikiId = params.wikiId as number;
	if (!wikiId) throw new Error("Missing wikiId in job params");

	const wiki = getWikiById(wikiId);
	if (!wiki) throw new Error(`Wiki ${wikiId} not found`);

	const repo = wiki.repo_id ? getRepo(wiki.repo_id) : undefined;
	if (!repo) throw new Error(`Repo not found for wiki ${wikiId}`);

	const effective = getEffectiveConfig(getAllSettings());
	const generationModel = resolveGenerationModel(
		typeof params.generationModel === "string" ? params.generationModel : effective.generationModel,
	);
	updateJobParams(job.id, { ...params, generationModel });

	// Page agents explore the checkout, so resume needs it on disk.
	const clonePath = repo.clone_path;
	if (!clonePath) {
		throw new Error("Repo has no clone on disk — regenerate the wiki instead of resuming");
	}

	const outline = JSON.parse(wiki.structure) as WikiOutline;
	const repoFilePaths = getRepoFilePaths(repo.id);

	const allWikiPages = getWikiPages(wiki.id);
	const failedPages = allWikiPages.filter(
		(p) => p.status === "failed" || p.status === "pending" || p.status === "generating",
	);

	if (failedPages.length === 0) {
		progress(100, "No failed pages to resume");
		return totals;
	}

	log.resume.info({ wikiId, failed: failedPages.length, total: allWikiPages.length }, "resuming");
	throwIfCancelled(signal);
	progress(3, "Verifying agent sandbox...");
	await runSandboxPreflight(generationModel, signal, totals);
	throwIfCancelled(signal);
	progress(5, `Resuming ${failedPages.length} failed pages...`);

	updateJobWikiId(job.id, wiki.id);
	updateWiki(wiki.id, { status: "generating" });

	const allPages = outline.sections.flatMap((s) =>
		s.pages.map((p) => ({ page: p, sectionTitle: s.title })),
	);

	const failedPageIds = new Set(failedPages.map((p) => p.page_id));
	const pagesToRetry = allPages.filter(({ page }) => failedPageIds.has(page.id));

	const totalPages = pagesToRetry.length;
	let completedCount = 0;

	log.resume.info(
		{ concurrency: effective.parallelPageLimit, pages: totalPages },
		"resuming pages",
	);
	const limit = pLimit(effective.parallelPageLimit);
	// A broken sandbox fails every page identically; once one page proves it,
	// skip the queued siblings instead of spawning more doomed CLI runs.
	let sandboxFailed = false;

	const resumeResults = await Promise.allSettled(
		pagesToRetry.map(({ page, sectionTitle }) =>
			limit(async () => {
				throwIfCancelled(signal);
				if (sandboxFailed) return;

				const wikiPage = allWikiPages.find((wp) => wp.page_id === page.id);
				if (!wikiPage) return;

				updateWikiPage(wikiPage.id, { status: "generating", error_message: null });

				const startTime = Date.now();
				const pageUsage = createPageUsageTracker(totals);
				try {
					const { content, diagrams, usage } = await withGenerationRetry(
						page.title,
						signal,
						() =>
							generatePage({
								repoName: `${repo.owner}/${repo.name}`,
								repoUrl: repo.url,
								defaultBranch: repo.default_branch,
								repoFiles: repoFilePaths,
								page,
								sectionTitle,
								outline,
								generationModel,
								clonePath,
								commitSha: repo.last_commit_sha,
								signal,
							}),
						{ onAttemptUsage: pageUsage.record },
					);

					const generationTimeMs = Date.now() - startTime;

					updateWikiPage(wikiPage.id, {
						content,
						diagrams: JSON.stringify(diagrams),
						status: "completed",
						prompt_tokens: pageUsage.totals.promptTokens,
						completion_tokens: pageUsage.totals.completionTokens,
						model: usage.modelId,
						generation_time_ms: generationTimeMs,
					});
				} catch (error) {
					recordPageFailure({
						error,
						logger: log.resume,
						action: "generation",
						pageTitle: page.title,
						pageDbId: wikiPage.id,
						startTime,
						pageUsage,
						onSandboxFailure: () => {
							sandboxFailed = true;
						},
					});
				}

				completedCount++;
				const pct = 5 + Math.floor((completedCount / totalPages) * 90);
				progress(pct, `Resumed ${completedCount}/${totalPages} pages`);
			}),
		),
	);
	throwFirstRejected(resumeResults);

	throwIfWikiValidationIssues({
		wikiId: wiki.id,
		pages: getWikiPages(wiki.id),
		outline,
		totalPages,
		action: "resume",
	});

	updateWiki(wiki.id, { status: "completed" });
	progress(100, "Resume complete!");

	return totals;
}
