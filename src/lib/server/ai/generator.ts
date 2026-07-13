import type { WikiOutline, WikiOutlinePage } from "$lib/types.js";
import { buildWikiPagePath, buildWikiPageSlugEntries } from "$lib/wiki-page-slugs.js";
import { config, getGenerationModel } from "../config.js";
import { log } from "../logger.js";
import {
	buildOutlinePrompt,
	getOutlineScaleLimits,
	type OutlineScaleLimits,
} from "../prompts/outline.js";
import { buildPagePrompt } from "../prompts/page.js";
import { buildUpdatePrompt, NO_CHANGES_SENTINEL } from "../prompts/update.js";
import { enforceDiagramPolicy } from "./diagram-policy.js";
import { enforceLinkPolicy } from "./link-policy.js";
import {
	AgentReportedFailureError,
	assertGeneratedPageValid,
	assertNoAgenticInfrastructureFailure,
	extractReportedFailure,
} from "./page-validation.js";
import { invokeGenerationModel } from "./provider.js";

const OUTLINE_DIAGRAM_TYPES = ["architecture", "flow", "class", "sequence"] as const;
const OUTLINE_DIAGRAM_TYPE_SET: ReadonlySet<string> = new Set(OUTLINE_DIAGRAM_TYPES);

export function buildOutlineSchema(limits: OutlineScaleLimits) {
	return {
		type: "object" as const,
		properties: {
			title: { type: "string" },
			description: { type: "string" },
			sections: {
				type: "array",
				minItems: 1,
				maxItems: limits.maxSections,
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						title: { type: "string" },
						description: { type: "string" },
						pages: {
							type: "array",
							minItems: 1,
							maxItems: limits.maxPagesPerSection,
							items: {
								type: "object",
								properties: {
									id: { type: "string" },
									title: { type: "string" },
									description: { type: "string" },
									filePaths: {
										type: "array",
										items: { type: "string" },
									},
									diagrams: {
										type: "array",
										items: {
											type: "string",
											enum: OUTLINE_DIAGRAM_TYPES,
										},
									},
								},
								// Strict structured-output providers reject schemas where a property is
								// omitted from required. The prompt tells models to return [] when no
								// diagram is useful, while runtime validation still tolerates older raw
								// JSON outlines that omit this field.
								required: ["id", "title", "description", "filePaths", "diagrams"],
								additionalProperties: false,
							},
						},
					},
					required: ["id", "title", "description", "pages"],
					additionalProperties: false,
				},
			},
		},
		required: ["title", "description", "sections"],
		additionalProperties: false,
	};
}

const DEFAULT_OUTLINE_LIMITS = getOutlineScaleLimits(Number.POSITIVE_INFINITY);

const PAGE_SCHEMA = {
	type: "object" as const,
	properties: {
		content: { type: "string" },
		// Structured escape hatch: a run that cannot read the checkout reports
		// the reason here instead of writing refusal prose into content.
		// Nullable + required: strict structured-output providers demand every
		// property key appear in `required`; null means the run succeeded.
		failure: { type: ["string", "null"] },
	},
	required: ["content", "failure"],
};

const UPDATE_SCHEMA = {
	type: "object" as const,
	properties: {
		noChangesNeeded: { type: "boolean" },
		// Nullable + required: OpenAI strict structured-outputs mode (used by Codex
		// CLI via --output-schema) demands every property key appear in `required`.
		// When noChangesNeeded=true the model returns null here.
		content: { type: ["string", "null"] },
		// Structured escape hatch — see PAGE_SCHEMA.failure.
		failure: { type: ["string", "null"] },
	},
	required: ["noChangesNeeded", "content", "failure"],
};

/**
 * Strip a leading `# <page title>` line if the model included one despite
 * the prompt forbidding it. The wiki viewer renders the title as an H1
 * itself, so a duplicated H1 shows as the title twice. Only the very first
 * non-empty line is considered, and only when it matches the page title
 * (case-insensitive, whitespace-collapsed). Non-matching H1s are left alone.
 */
export function stripLeadingTitleHeading(content: string, pageTitle: string): string {
	if (!content) return content;
	const match = content.match(/^\s*#\s+([^\n]+?)\s*\n+/);
	if (!match) return content;
	const normalize = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
	if (normalize(match[1]) !== normalize(pageTitle)) return content;
	return content.slice(match[0].length);
}

// Headings the model sometimes echoes back from prompt policy wording.
// Matching is on a normalized form (lowercased, punctuation collapsed).
const META_POLICY_HEADINGS: ReadonlySet<string> = new Set([
	"code first",
	"source of truth",
	"code vs docs",
	"docs vs code",
	"trust hierarchy",
	"source trust hierarchy",
]);

function normalizeHeadingText(text: string): string {
	return text
		.replace(/[`*_~]+/g, "")
		.replace(/[^\p{L}\p{N}\s]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

/**
 * Remove or normalize H2/H3 headings whose text is either (a) prompt-policy
 * wording that leaked through, or (b) a bare inline-code span which the
 * prompt forbids but the model occasionally emits anyway.
 *
 * Content inside fenced code blocks is left untouched.
 */
export function sanitizeLeakyHeadings(content: string): string {
	if (!content) return content;

	const lines = content.split("\n");
	const out: string[] = [];
	let inFence = false;
	let fenceChar: "`" | "~" | "" = "";

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];

		// Toggle fence state on ``` or ~~~ boundaries. Same char type required
		// to close so nested mixed fences don't confuse us.
		const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
		if (fenceMatch) {
			const marker = fenceMatch[1][0] as "`" | "~";
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
			} else if (marker === fenceChar) {
				inFence = false;
				fenceChar = "";
			}
			out.push(line);
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}

		const headingMatch = line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
		if (headingMatch) {
			const level = headingMatch[1];
			const text = headingMatch[2];

			if (META_POLICY_HEADINGS.has(normalizeHeadingText(text))) {
				// Also consume a trailing blank line so we don't leave two blanks.
				if (i + 1 < lines.length && lines[i + 1].trim() === "") {
					i++;
				}
				continue;
			}

			// Whole-heading inline code span → unwrap. Mixed headings (code +
			// prose) are left alone to stay conservative.
			const codeSpanMatch = text.match(/^`([^`]+)`$/);
			if (codeSpanMatch) {
				out.push(`${level} ${codeSpanMatch[1]}`);
				continue;
			}
		}

		out.push(line);
	}

	return out.join("\n");
}

export function extractJson(text: string): string {
	let cleaned = text.replace(/```json\n?/g, "").replace(/```\n?/g, "");

	const firstBrace = cleaned.indexOf("{");
	const lastBrace = cleaned.lastIndexOf("}");
	if (firstBrace !== -1 && lastBrace > firstBrace) {
		cleaned = cleaned.slice(firstBrace, lastBrace + 1);
	}

	return cleaned.trim();
}

/**
 * Outline summary for page prompts: numbered entries carrying the wiki path
 * each page renders at, so generated pages can cross-link sibling pages
 * instead of duplicating their coverage. Numbering mirrors the viewer's
 * derived decimal numbering (section.page from outline order).
 */
export function buildOutlineSummaryWithLinks(outline: WikiOutline, repoName: string): string {
	const [owner, repo] = repoName.split("/");
	const slugByPageId = new Map(
		buildWikiPageSlugEntries(outline).map((entry) => [entry.pageId, entry.slug]),
	);
	return outline.sections
		.map((section, sectionIndex) => {
			const pages = section.pages
				.map((page, pageIndex) => {
					const slug = slugByPageId.get(page.id);
					const path =
						owner && repo && slug ? buildWikiPagePath({ owner, repo, pageSlug: slug }) : null;
					const number = `${sectionIndex + 1}.${pageIndex + 1}`;
					return `  - ${number} ${page.title}: ${page.description}${path ? ` (path: ${path})` : ""}`;
				})
				.join("\n");
			return `- **${sectionIndex + 1}. ${section.title}**\n${pages}`;
		})
		.join("\n");
}

export interface GenerationUsage {
	promptTokens: number;
	completionTokens: number;
	modelId: string;
	/**
	 * CLI-reported cost when available. More accurate than recomputing from
	 * token counts because it prices cache creation/reads correctly — matters
	 * most for agentic runs, which are cache-heavy.
	 */
	costUsd?: number;
	/**
	 * Cache-served subset of promptTokens (Codex only — Claude reports costUsd
	 * directly). Lets cost estimation apply the cached-input discount instead
	 * of pricing all input at the full rate.
	 */
	cachedTokens?: number;
}

/**
 * Deterministically trim outline overshoot instead of failing the job. The
 * schema's maxItems constrains Codex runs server-side, but Claude runs have
 * no schema enforcement — a model that writes one extra page or section
 * shouldn't cost an entire generation. Trailing entries are the ones beyond
 * the requested scale, so dropping them degrades coverage, not correctness.
 * Malformed outlines pass through untouched for validateOutline to report.
 */
export function clampOutlineToLimits(
	outline: WikiOutline,
	limits: OutlineScaleLimits,
): WikiOutline {
	if (!isRecord(outline) || !Array.isArray(outline.sections)) return outline;

	let droppedPages = 0;
	const droppedSections = Math.max(0, outline.sections.length - limits.maxSections);
	const sections = outline.sections.slice(0, limits.maxSections).map((section) => {
		if (!isRecord(section) || !Array.isArray(section.pages)) return section;
		if (section.pages.length <= limits.maxPagesPerSection) return section;
		droppedPages += section.pages.length - limits.maxPagesPerSection;
		return { ...section, pages: section.pages.slice(0, limits.maxPagesPerSection) };
	});

	if (droppedSections === 0 && droppedPages === 0) return outline;
	log.generator.warn(
		{ droppedSections, droppedPages, ...limits },
		"outline overshot scale limits; trimmed trailing entries",
	);
	return { ...outline, sections };
}

export function parseOutlineResponse(
	result: {
		text: string;
		structuredOutput?: unknown;
	},
	limits: OutlineScaleLimits = DEFAULT_OUTLINE_LIMITS,
): WikiOutline {
	if (result.structuredOutput !== undefined) {
		const outline = clampOutlineToLimits(result.structuredOutput as WikiOutline, limits);
		validateOutline(outline, limits);
		return outline;
	}

	const jsonStr = extractJson(result.text);

	try {
		const outline = clampOutlineToLimits(JSON.parse(jsonStr) as WikiOutline, limits);
		validateOutline(outline, limits);
		return outline;
	} catch (error) {
		throw new Error(
			`Failed to parse outline JSON: ${error instanceof Error ? error.message : String(error)}\n\nRaw response:\n${result.text.slice(0, 500)}`,
		);
	}
}

export async function generateOutline(params: {
	repoName: string;
	fileTree: string;
	readme: string | null;
	fileCount: number;
	languages: string[];
	modelId?: string;
	signal?: AbortSignal;
}): Promise<{ outline: WikiOutline; usage: GenerationUsage }> {
	const modelId = params.modelId || config.generationModel;
	log.generator.info({ repo: params.repoName, model: modelId }, "generating outline");
	const prompt = buildOutlinePrompt(params);
	const outlineLimits = getOutlineScaleLimits(params.fileCount);

	const result = await invokeGenerationModel({
		prompt,
		systemPrompt:
			"You are a JSON generator. Output ONLY valid JSON with no prose, no markdown fences, no explanation. Start your response with { and end with }.",
		modelId,
		jsonSchema: buildOutlineSchema(outlineLimits),
		timeoutMs: 10 * 60 * 1000,
		signal: params.signal,
	});

	const usage: GenerationUsage = {
		promptTokens: result.inputTokens ?? 0,
		completionTokens: result.outputTokens ?? 0,
		modelId,
		costUsd: result.costUsd,
		cachedTokens: result.cachedInputTokens,
	};

	try {
		return { outline: parseOutlineResponse(result, outlineLimits), usage };
	} catch (error) {
		throw withUsage(error, usage);
	}
}

function hasText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function validateOutline(
	outline: WikiOutline,
	limits: OutlineScaleLimits = DEFAULT_OUTLINE_LIMITS,
): void {
	if (!isRecord(outline)) throw new Error("Invalid outline object");
	if (!hasText(outline.title)) throw new Error("Outline missing title");
	if (!hasText(outline.description)) throw new Error("Outline missing description");
	if (!outline.sections || !Array.isArray(outline.sections)) {
		throw new Error("Outline missing sections array");
	}
	if (outline.sections.length === 0) throw new Error("Outline has no sections");
	if (outline.sections.length > limits.maxSections) {
		throw new Error(
			`Outline has too many sections (${outline.sections.length} > ${limits.maxSections})`,
		);
	}

	const seenSectionIds = new Set<string>();
	const seenPageIds = new Set<string>();
	let totalPages = 0;

	for (const section of outline.sections) {
		if (!isRecord(section)) {
			throw new Error(`Invalid section: ${JSON.stringify(section)}`);
		}
		if (!hasText(section.id) || !hasText(section.title) || !hasText(section.description)) {
			throw new Error(`Invalid section: ${JSON.stringify(section)}`);
		}
		if (seenSectionIds.has(section.id)) {
			throw new Error(`Duplicate section id: ${section.id}`);
		}
		seenSectionIds.add(section.id);
		if (!section.pages || !Array.isArray(section.pages)) {
			throw new Error(`Section ${section.id} missing pages array`);
		}
		if (section.pages.length === 0) {
			throw new Error(`Section ${section.id} has no pages`);
		}
		if (section.pages.length > limits.maxPagesPerSection) {
			throw new Error(
				`Section ${section.id} has too many pages (${section.pages.length} > ${limits.maxPagesPerSection})`,
			);
		}
		for (const page of section.pages) {
			if (!isRecord(page)) {
				throw new Error(`Invalid page in section ${section.id}: ${JSON.stringify(page)}`);
			}
			if (!hasText(page.id) || !hasText(page.title) || !hasText(page.description)) {
				throw new Error(`Invalid page in section ${section.id}: ${JSON.stringify(page)}`);
			}
			// Page IDs must be globally unique: pages are keyed by page_id in the DB
			// (createWikiPage's ON CONFLICT overwrites), so a collision silently drops
			// a page while still passing the outline↔pages count check.
			if (seenPageIds.has(page.id)) {
				throw new Error(`Duplicate page id: ${page.id}`);
			}
			seenPageIds.add(page.id);
			totalPages++;
			if (!isStringArray(page.filePaths)) {
				throw new Error(`Page ${page.id} missing filePaths string array`);
			}
			if (
				page.diagrams !== undefined &&
				(!isStringArray(page.diagrams) ||
					page.diagrams.some((diagram) => !OUTLINE_DIAGRAM_TYPE_SET.has(diagram)))
			) {
				throw new Error(`Page ${page.id} has invalid diagrams array`);
			}
		}
	}

	if (totalPages > limits.maxTotalPages) {
		throw new Error(`Outline has too many pages (${totalPages} > ${limits.maxTotalPages})`);
	}
}

// Read-only exploration tools for agentic generation. No Bash/Write so the
// agent cannot mutate the checkout or run arbitrary commands.
const AGENTIC_TOOLS = ["Read", "Grep", "Glob"] as const;
// Per-call guardrails: exploration multiplies turns, so cap both spend and time.
const AGENTIC_MAX_BUDGET_USD = 2;
const AGENTIC_TIMEOUT_MS = 20 * 60 * 1000;

// codex exec's --output-schema suppresses tool use entirely — the model
// answers immediately in the constrained format, hallucinating instead of
// exploring. Agentic Codex therefore runs schema-less ("final-message"
// output mode); the driver picks the last agent message as result.text.
function isCodexModel(modelId: string): boolean {
	return getGenerationModel(modelId)?.provider === "codex-cli";
}

// Post-generation validation can throw after the model already spent tokens.
// Attach that spend to the error so the retry layer can still account for a
// failed attempt instead of silently dropping its cost.
function withUsage<E>(error: E, usage: GenerationUsage): E {
	if (error && typeof error === "object") {
		(error as { usage?: GenerationUsage }).usage = usage;
	}
	return error;
}

export async function generatePage(params: {
	repoName: string;
	repoUrl?: string | null;
	defaultBranch?: string | null;
	repoFiles?: readonly string[];
	page: WikiOutlinePage;
	sectionTitle: string;
	outline: WikiOutline;
	generationModel?: string;
	/** Repo checkout the agent explores. */
	clonePath: string;
	/** Commit the checkout is at — pins citation links to a stable ref. */
	commitSha?: string | null;
	/** Job cancellation signal, forwarded to the CLI driver. */
	signal?: AbortSignal;
}): Promise<{ content: string; diagrams: string[]; usage: GenerationUsage }> {
	const modelId = params.generationModel || config.generationModel;

	log.generator.info({ page: params.page.title, model: modelId }, "generating page");

	const outlineSummary = buildOutlineSummaryWithLinks(params.outline, params.repoName);
	const isCodex = isCodexModel(modelId);
	// The first page of a multi-page section is that section's overview (an
	// outline invariant) — it owns the section's component map, so the prompt
	// differs from child pages. Single-page sections get the child treatment:
	// there are no siblings to defer detail to.
	const section = params.outline.sections.find((s) => s.pages.some((p) => p.id === params.page.id));
	const isSectionOverview =
		!!section && section.pages.length > 1 && section.pages[0].id === params.page.id;
	const prompt = buildPagePrompt({
		repoName: params.repoName,
		pageTitle: params.page.title,
		pageDescription: params.page.description,
		sectionTitle: params.sectionTitle,
		seedFilePaths: params.page.filePaths || [],
		suggestedDiagrams: params.page.diagrams || [],
		outline: outlineSummary,
		isSectionOverview,
		outputMode: isCodex ? "final-message" : "schema",
	});
	const result = await invokeGenerationModel({
		prompt,
		modelId,
		jsonSchema: isCodex ? undefined : PAGE_SCHEMA,
		cwd: params.clonePath,
		tools: AGENTIC_TOOLS,
		maxBudgetUsd: AGENTIC_MAX_BUDGET_USD,
		timeoutMs: AGENTIC_TIMEOUT_MS,
		signal: params.signal,
	});

	const usage: GenerationUsage = {
		promptTokens: result.inputTokens ?? 0,
		completionTokens: result.outputTokens ?? 0,
		modelId,
		costUsd: result.costUsd,
		cachedTokens: result.cachedInputTokens,
	};

	try {
		const so = result.structuredOutput as { content?: string; failure?: string | null } | undefined;
		// The structured failure signal (schema field or sentinel line) is
		// checked before any prose heuristics — it is the deterministic path.
		const reportedFailure = so?.failure ?? extractReportedFailure(result.text);
		if (reportedFailure) {
			throw new AgentReportedFailureError(`page "${params.page.title}"`, reportedFailure);
		}
		const rawContent = stripLeadingTitleHeading(so?.content ?? result.text, params.page.title);
		assertNoAgenticInfrastructureFailure(rawContent, `page "${params.page.title}"`);
		const sanitized = sanitizeLeakyHeadings(rawContent);
		const { content: diagramContent, diagrams } = enforceDiagramPolicy(sanitized);
		const content = enforceLinkPolicy(diagramContent, {
			repoUrl: params.repoUrl,
			defaultBranch: params.defaultBranch,
			commitSha: params.commitSha,
			repoFiles: params.repoFiles,
		});
		assertGeneratedPageValid({
			title: params.page.title,
			content,
			diagrams,
			repoFiles: params.repoFiles,
			sourceFilePaths: params.page.filePaths,
		});
		return { content, diagrams, usage };
	} catch (error) {
		throw withUsage(error, usage);
	}
}

export async function generatePageUpdate(params: {
	repoName: string;
	repoUrl?: string | null;
	defaultBranch?: string | null;
	repoFiles?: readonly string[];
	changeTitle: string;
	changeDescription: string;
	changeDiff: string;
	currentPageContent: string;
	pageTitle: string;
	filePaths: string[];
	outline: string;
	generationModel?: string;
	/** Updated repo checkout the agent explores. */
	clonePath: string;
	/** Commit the checkout is at — pins citation links to a stable ref. */
	commitSha?: string | null;
	/** Job cancellation signal, forwarded to the CLI driver. */
	signal?: AbortSignal;
}): Promise<{ content: string | null; diagrams: string[]; usage: GenerationUsage }> {
	const modelId = params.generationModel || config.generationModel;
	log.generator.info({ page: params.pageTitle, model: modelId }, "updating page");

	const isCodex = isCodexModel(modelId);
	const prompt = buildUpdatePrompt({
		repoName: params.repoName,
		changeTitle: params.changeTitle,
		changeDescription: params.changeDescription,
		changeDiff: params.changeDiff,
		currentPageContent: params.currentPageContent,
		pageTitle: params.pageTitle,
		seedFilePaths: params.filePaths,
		outline: params.outline,
		outputMode: isCodex ? "final-message" : "schema",
	});

	const result = await invokeGenerationModel({
		prompt,
		modelId,
		jsonSchema: isCodex ? undefined : UPDATE_SCHEMA,
		cwd: params.clonePath,
		tools: AGENTIC_TOOLS,
		maxBudgetUsd: AGENTIC_MAX_BUDGET_USD,
		timeoutMs: AGENTIC_TIMEOUT_MS,
		signal: params.signal,
	});

	const usage: GenerationUsage = {
		promptTokens: result.inputTokens ?? 0,
		completionTokens: result.outputTokens ?? 0,
		modelId,
		costUsd: result.costUsd,
		cachedTokens: result.cachedInputTokens,
	};

	try {
		const so = result.structuredOutput as
			| { noChangesNeeded?: boolean; content?: string; failure?: string | null }
			| undefined;
		// The structured failure signal (schema field or sentinel line) is
		// checked before any prose heuristics — it is the deterministic path.
		const reportedFailure = so?.failure ?? extractReportedFailure(result.text);
		if (reportedFailure) {
			throw new AgentReportedFailureError(`page update "${params.pageTitle}"`, reportedFailure);
		}
		if (so?.noChangesNeeded) {
			return { content: null, diagrams: [], usage };
		}
		if (isCodex && result.text.trim() === NO_CHANGES_SENTINEL) {
			return { content: null, diagrams: [], usage };
		}
		const rawContent = stripLeadingTitleHeading(so?.content ?? result.text, params.pageTitle);
		assertNoAgenticInfrastructureFailure(rawContent, `page update "${params.pageTitle}"`);
		const sanitized = sanitizeLeakyHeadings(rawContent);
		const { content: diagramContent, diagrams } = enforceDiagramPolicy(sanitized);
		const content = enforceLinkPolicy(diagramContent, {
			repoUrl: params.repoUrl,
			defaultBranch: params.defaultBranch,
			commitSha: params.commitSha,
			repoFiles: params.repoFiles,
		});
		assertGeneratedPageValid({
			title: params.pageTitle,
			content,
			diagrams,
		});
		return { content, diagrams, usage };
	} catch (error) {
		throw withUsage(error, usage);
	}
}
