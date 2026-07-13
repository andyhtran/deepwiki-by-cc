import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Integration tests for the queue state machine: real SQLite, real git
// fixtures, real generator/retry/validation logic — only the model provider
// and the config data dir are scripted.
//
// The data dir is redirected via mock.module rather than DEEPWIKI_DATA_DIR:
// module instances are shared across test files in one bun run, so if any
// earlier file already imported config, an env override here would be too
// late — but module mocks are file-scoped and patch retroactively. This does
// assume no earlier test file triggers getDb() (the db handle is a module
// singleton created on first use); today none does.
const dataDir = mkdtempSync(join(tmpdir(), "deepwiki-itest-data-"));
const fixturesRoot = mkdtempSync(join(tmpdir(), "deepwiki-itest-fixtures-"));

const realConfigModule = await import("$lib/server/config.js");
mock.module("$lib/server/config.js", () => ({
	...realConfigModule,
	config: { ...realConfigModule.config, dataDir },
}));

// Own the settings module too: another test file's mock of it can leak into
// this file's transitive imports (bun module mocks restore incompletely for
// modules bound by files evaluated later). Serial page generation makes the
// sibling-skip assertions deterministic.
const settingsStore: Record<string, string> = { parallelPageLimit: "1" };
mock.module("$lib/server/db/settings.js", () => ({
	setSetting: (key: string, value: string) => {
		settingsStore[key] = value;
	},
	getAllSettings: () => ({ ...settingsStore }),
}));

interface ProviderOptions {
	prompt: string;
	jsonSchema?: Record<string, unknown>;
	cwd?: string;
	signal?: AbortSignal;
}

interface ProviderResult {
	text: string;
	structuredOutput?: unknown;
	inputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
	cachedInputTokens?: number;
}

const TOKENS = { inputTokens: 10, outputTokens: 5 };

const calls: { kind: "preflight" | "outline" | "page" | "update"; prompt: string }[] = [];
let onOutline: (options: ProviderOptions) => ProviderResult;
let onPage: (options: ProviderOptions) => ProviderResult;
let onUpdate: (options: ProviderOptions) => ProviderResult;

mock.module("$lib/server/ai/provider.js", () => ({
	invokeGenerationModel: async (options: ProviderOptions): Promise<ProviderResult> => {
		if (options.prompt.startsWith("Read the file marker.txt")) {
			calls.push({ kind: "preflight", prompt: options.prompt });
			// Echo the real probe file so the nonce round-trip is exercised.
			const nonce = readFileSync(join(options.cwd ?? "", "marker.txt"), "utf-8").trim();
			return { text: nonce, ...TOKENS };
		}
		if (options.jsonSchema) {
			calls.push({ kind: "outline", prompt: options.prompt });
			return onOutline(options);
		}
		if (options.prompt.includes("updating a wiki page after code changes")) {
			calls.push({ kind: "update", prompt: options.prompt });
			return onUpdate(options);
		}
		calls.push({ kind: "page", prompt: options.prompt });
		return onPage(options);
	},
}));

const { CodexSandboxError } = await import("$lib/server/ai/codex-cli.js");
const { markCliTransportError } = await import("$lib/server/ai/transport-error.js");
const { resetSandboxPreflightCache } = await import("$lib/server/ai/sandbox-preflight.js");
const { createGenerationTotals, handleFullGeneration, handleSync } = await import(
	"$lib/server/queue/handlers.js"
);
const { JobCancelledError } = await import("$lib/server/queue/retry.js");
const { createJob, getJob } = await import("$lib/server/db/jobs.js");
const { createRepo, updateRepo } = await import("$lib/server/db/repos.js");
const { insertDocument } = await import("$lib/server/db/documents.js");
const { createWiki, createWikiPage, failWikiIfGenerating, getWikiById, getWikiPages, updateWiki } =
	await import("$lib/server/db/wikis.js");

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function initGitRepo(dir: string, files: Record<string, string>): string {
	mkdirSync(dir, { recursive: true });
	writeFiles(dir, files);
	git(dir, "init", "-b", "main");
	commitAll(dir, "init");
	return git(dir, "rev-parse", "HEAD");
}

function writeFiles(dir: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
}

function commitAll(dir: string, message: string): string {
	git(dir, "add", "-A");
	git(dir, "-c", "user.email=test@test", "-c", "user.name=test", "commit", "-m", message);
	return git(dir, "rev-parse", "HEAD");
}

const PAGE_MARKDOWN = "## Section\n\nDocumented from the scanned source files.";

function outlineResult(): ProviderResult {
	return {
		text: "",
		structuredOutput: {
			title: "Fixture Wiki",
			description: "Generated for tests",
			sections: [
				{
					id: "core",
					title: "Core",
					description: "Core behavior",
					pages: [
						{
							id: "overview",
							title: "Overview",
							description: "Entry point",
							filePaths: ["index.ts"],
							diagrams: [],
						},
						{
							id: "details",
							title: "Details",
							description: "Helpers",
							filePaths: ["util.ts"],
							diagrams: [],
						},
					],
				},
			],
		},
		...TOKENS,
	};
}

function fullGenerationJob(fixtureDir: string) {
	const repo = createRepo({
		owner: "local",
		name: fixtureDir.split("/").at(-1) ?? "fixture",
		url: fixtureDir,
	});
	return createJob({
		type: "full-generation",
		repo_id: repo.id,
		params: {
			repoUrl: fixtureDir,
			isLocal: true,
			localPath: fixtureDir,
			generationModel: "gpt-5.5",
		},
	});
}

const noProgress = () => {};

beforeEach(() => {
	calls.length = 0;
	resetSandboxPreflightCache();
	onOutline = outlineResult;
	onPage = () => ({ text: PAGE_MARKDOWN, ...TOKENS });
	onUpdate = () => ({ text: PAGE_MARKDOWN, ...TOKENS });
});

afterAll(() => {
	rmSync(dataDir, { recursive: true, force: true });
	rmSync(fixturesRoot, { recursive: true, force: true });
});

const FIXTURE_FILES = {
	"index.ts": "export const main = 1;\n",
	"util.ts": "export const helper = 2;\n",
};

describe("handleFullGeneration", () => {
	test("happy path: completes wiki, pages, and token accounting", async () => {
		const fixtureDir = join(fixturesRoot, "happy");
		initGitRepo(fixtureDir, FIXTURE_FILES);
		const job = fullGenerationJob(fixtureDir);
		const totals = createGenerationTotals();

		await handleFullGeneration(job, noProgress, undefined, totals);

		const wikiId = getJob(job.id)?.wiki_id;
		expect(wikiId).toBeNumber();
		expect(getWikiById(wikiId!)?.status).toBe("completed");

		const pages = getWikiPages(wikiId!);
		expect(pages.map((p) => p.status)).toEqual(["completed", "completed"]);
		expect(pages.every((p) => p.content?.includes("Documented from"))).toBeTrue();
		expect(pages.every((p) => (p.prompt_tokens ?? 0) > 0)).toBeTrue();

		// preflight + outline + 2 pages, all counted into job totals.
		expect(calls.map((c) => c.kind)).toEqual(["preflight", "outline", "page", "page"]);
		expect(totals.promptTokens).toBe(4 * TOKENS.inputTokens);
		expect(totals.cost).toBeGreaterThan(0);
	});

	test("agent-reported failure retries once, then fails page and wiki", async () => {
		const fixtureDir = join(fixturesRoot, "agent-failure");
		initGitRepo(fixtureDir, FIXTURE_FILES);
		const job = fullGenerationJob(fixtureDir);
		const totals = createGenerationTotals();

		onPage = (options) => {
			if (options.prompt.includes("- **Page**: Details")) {
				return { text: "GENERATION_FAILED: sandboxed reads returned nothing", ...TOKENS };
			}
			return { text: PAGE_MARKDOWN, ...TOKENS };
		};

		await expect(handleFullGeneration(job, noProgress, undefined, totals)).rejects.toThrow(
			"pages failed during generation",
		);

		const wikiId = getJob(job.id)?.wiki_id;
		expect(getWikiById(wikiId!)?.status).toBe("failed");

		const details = getWikiPages(wikiId!).find((p) => p.page_id === "details");
		expect(details?.status).toBe("failed");
		expect(details?.error_message).toContain("reported failure");
		// Both attempts' spend lands on the failed page row.
		expect(details?.prompt_tokens).toBe(2 * TOKENS.inputTokens);
		expect(calls.filter((c) => c.kind === "page").length).toBe(3);
	});

	test("sandbox breakage fails fast and skips queued sibling pages", async () => {
		const fixtureDir = join(fixturesRoot, "sandbox-broken");
		initGitRepo(fixtureDir, FIXTURE_FILES);
		const job = fullGenerationJob(fixtureDir);

		onPage = () => {
			throw new CodexSandboxError("bwrap: No permissions to create a new namespace");
		};

		await expect(
			handleFullGeneration(job, noProgress, undefined, createGenerationTotals()),
		).rejects.toBeInstanceOf(CodexSandboxError);

		// Only the first page ever reached the provider; the queued sibling was
		// skipped instead of spawning another doomed run.
		expect(calls.filter((c) => c.kind === "page").length).toBe(1);

		const wikiId = getJob(job.id)?.wiki_id;
		const pages = getWikiPages(wikiId!);
		expect(pages.find((p) => p.page_id === "overview")?.status).toBe("failed");
		expect(pages.find((p) => p.page_id === "details")?.status).toBe("pending");

		// The handler leaves the wiki in-flight; the worker's failure path
		// downgrades it to failed (resumable). Mirror that contract here.
		expect(getWikiById(wikiId!)?.status).toBe("generating");
		failWikiIfGenerating(wikiId!);
		expect(getWikiById(wikiId!)?.status).toBe("failed");
	});

	test("cancellation mid-page fails the job with JobCancelledError", async () => {
		const fixtureDir = join(fixturesRoot, "cancelled");
		initGitRepo(fixtureDir, FIXTURE_FILES);
		const job = fullGenerationJob(fixtureDir);
		const controller = new AbortController();

		onPage = () => {
			// Simulate the driver seeing its process killed by the abort.
			controller.abort();
			throw markCliTransportError(new Error("Codex CLI exit code 143: SIGTERM"));
		};

		await expect(
			handleFullGeneration(job, noProgress, controller.signal, createGenerationTotals()),
		).rejects.toBeInstanceOf(JobCancelledError);

		const wikiId = getJob(job.id)?.wiki_id;
		const pages = getWikiPages(wikiId!);
		expect(pages.find((p) => p.page_id === "overview")?.status).toBe("failed");
		expect(pages.find((p) => p.page_id === "details")?.status).toBe("pending");
		failWikiIfGenerating(wikiId!);
		expect(getWikiById(wikiId!)?.status).toBe("failed");
	});

	test("a passing sandbox preflight is cached across jobs", async () => {
		const firstDir = join(fixturesRoot, "preflight-a");
		const secondDir = join(fixturesRoot, "preflight-b");
		initGitRepo(firstDir, FIXTURE_FILES);
		initGitRepo(secondDir, FIXTURE_FILES);

		await handleFullGeneration(
			fullGenerationJob(firstDir),
			noProgress,
			undefined,
			createGenerationTotals(),
		);
		await handleFullGeneration(
			fullGenerationJob(secondDir),
			noProgress,
			undefined,
			createGenerationTotals(),
		);

		expect(calls.filter((c) => c.kind === "preflight").length).toBe(1);
	});
});

describe("handleSync", () => {
	test("skips contentless affected pages without wedging the sync", async () => {
		// Origin repo the sync pulls from, plus a pre-seeded clone in dataDir
		// exactly where cloneRepo expects it.
		const originDir = join(fixturesRoot, "sync-origin");
		const initialSha = initGitRepo(originDir, {
			"index.ts": "export const main = 1;\n",
			"orphan.ts": "export const orphan = 2;\n",
		});
		const clonePath = join(dataDir, "repos", "testo_syncrepo");
		mkdirSync(dirname(clonePath), { recursive: true });
		execFileSync("git", ["clone", originDir, clonePath], { stdio: "pipe" });

		const repo = createRepo({ owner: "testo", name: "syncrepo", url: originDir });
		updateRepo(repo.id, {
			clone_path: clonePath,
			last_commit_sha: initialSha,
			default_branch: "main",
		});
		insertDocument({ repo_id: repo.id, file_path: "index.ts", content_hash: "h1" });
		insertDocument({ repo_id: repo.id, file_path: "orphan.ts", content_hash: "h2" });

		const structure = {
			title: "Sync Wiki",
			description: "Seeded",
			sections: [
				{
					id: "core",
					title: "Core",
					description: "Core",
					pages: [
						{
							id: "overview",
							title: "Overview",
							description: "Entry",
							filePaths: ["index.ts"],
							diagrams: [],
						},
						{
							id: "orphan",
							title: "Orphan",
							description: "Never generated",
							filePaths: ["orphan.ts"],
							diagrams: [],
						},
					],
				},
			],
		};
		const wiki = createWiki({
			repo_id: repo.id,
			title: structure.title,
			description: structure.description,
			structure: JSON.stringify(structure),
			model: "gpt-5.5",
			source_type: "github",
		});
		updateWiki(wiki.id, { status: "completed" });
		createWikiPage({
			wiki_id: wiki.id,
			page_id: "overview",
			title: "Overview",
			parent_id: "core",
			sort_order: 0,
			file_paths: JSON.stringify(["index.ts"]),
			content: "## Overview\n\nExisting verified docs.",
			status: "completed",
		});
		// A page that failed before ever producing content — its files changed
		// too, but only resume can regenerate it.
		createWikiPage({
			wiki_id: wiki.id,
			page_id: "orphan",
			title: "Orphan",
			parent_id: "core",
			sort_order: 1,
			file_paths: JSON.stringify(["orphan.ts"]),
			status: "failed",
		});

		writeFiles(originDir, {
			"index.ts": "export const main = 2;\n",
			"orphan.ts": "export const orphan = 3;\n",
		});
		commitAll(originDir, "change both files");

		onUpdate = () => ({ text: "## Overview\n\nUpdated docs for the new value.", ...TOKENS });

		const job = createJob({
			type: "sync",
			repo_id: repo.id,
			params: { owner: "testo", repo: "syncrepo", generationModel: "gpt-5.5" },
		});

		// The wedge regression: this used to throw page_incomplete because the
		// contentless page was marked 'generating' and then skipped.
		await handleSync(job, noProgress, undefined, createGenerationTotals());

		const pages = getWikiPages(wiki.id);
		const overview = pages.find((p) => p.page_id === "overview");
		expect(overview?.status).toBe("completed");
		expect(overview?.content).toContain("Updated docs");

		const orphan = pages.find((p) => p.page_id === "orphan");
		expect(orphan?.status).toBe("failed");
		expect(orphan?.content).toBeNull();
		expect(calls.filter((c) => c.kind === "update").length).toBe(1);

		// Completion stays honest: the sync succeeded, but the wiki still has a
		// failed page, so it must surface as failed (resumable), not completed.
		expect(getWikiById(wiki.id)?.status).toBe("failed");
	});
});
