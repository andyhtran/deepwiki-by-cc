#!/usr/bin/env bun
/**
 * End-to-end smoke runs against pinned public repositories, with the REAL
 * model provider — the layer unit/integration tests cannot cover. Spends
 * real money (a few dollars for `full`, well under a dollar for `sync`), so
 * every spending run requires --yes.
 *
 * Targets are small public repos that rarely change. Sync determinism comes
 * from history, not pushes: the sync command rewinds the stored
 * last_commit_sha to a pinned older commit, so the app diffs a fixed,
 * publicly reproducible range (base..HEAD). If a target's HEAD moves, the
 * range changes — re-derive expectations then.
 *
 * Assertions are structural (job completes, page/wiki statuses, nothing
 * stuck in 'generating'), never content-based: model output is stochastic.
 *
 * Usage (local, outside Docker — needs the codex/claude CLI on the host):
 *   bun run smoke:e2e list
 *   bun run smoke:e2e full copycat --yes         # once per data dir
 *   bun run smoke:e2e sync copycat --yes         # rewinds SHA, then syncs
 *   DEEPWIKI_DATA_DIR=/tmp/x bun scripts/e2e-smoke.ts full ghostterm --yes
 *
 * State lives in .e2e-data/ by default (gitignored) so `sync` can reuse the
 * wiki `full` created. Inside Docker, the equivalent flow is the app's API
 * (POST /api/generate {repoUrl}, then POST /api/wikis/{owner}/{repo}/update
 * after rewinding last_commit_sha in the container's SQLite).
 */

interface SmokeTarget {
	repoUrl: string;
	owner: string;
	name: string;
	/** Older public commit; sync exercises the fixed diff baseSha..HEAD. */
	syncBaseSha: string;
	syncBaseNote: string;
}

const TARGETS: Record<string, SmokeTarget> = {
	copycat: {
		repoUrl: "https://github.com/andyhtran/CopyCat",
		owner: "andyhtran",
		name: "CopyCat",
		syncBaseSha: "1f5b01d476d8589625d94fc2603722ffdbe30da1",
		syncBaseNote:
			"base is 3 commits before HEAD: the diff adds the Secure Input feature (3 new Swift sources + tests) and modifies PasteHandler.swift and CopyCatApp.swift",
	},
	ghostterm: {
		repoUrl: "https://github.com/andyhtran/GhostTerm",
		owner: "andyhtran",
		name: "GhostTerm",
		syncBaseSha: "b2eb8443b7ef8ed222ac8b97a62bc654187b4224",
		syncBaseNote:
			"base is 2 commits before HEAD: the diff is the PTY shutdown refactor (pty-helper/src/main.rs, src/main.ts, version metadata)",
	},
};

const [command, targetKey] = process.argv.slice(2);
const confirmed = process.argv.includes("--yes") || process.env.DEEPWIKI_E2E_YES === "1";

function argValue(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index !== -1 ? process.argv[index + 1] : undefined;
}

function usage(exitCode: number): never {
	console.log("Usage: bun scripts/e2e-smoke.ts <list|full|sync> [target] [--yes] [--model <id>]");
	console.log(`Targets: ${Object.keys(TARGETS).join(", ")}`);
	process.exit(exitCode);
}

if (command === "list" || command === undefined) {
	for (const [key, target] of Object.entries(TARGETS)) {
		console.log(`${key}: ${target.repoUrl}`);
		console.log(`  sync base: ${target.syncBaseSha}`);
		console.log(`  ${target.syncBaseNote}`);
	}
	process.exit(command === "list" ? 0 : 1);
}

if (command !== "full" && command !== "sync") usage(1);
const target = targetKey ? TARGETS[targetKey] : undefined;
if (!target) usage(1);

if (!confirmed) {
	console.error(
		`This runs a real ${command === "full" ? "full generation (a few dollars)" : "sync (well under a dollar)"} against ${target.repoUrl}.`,
	);
	console.error("Re-run with --yes to proceed.");
	process.exit(1);
}

// The data dir must be pinned before any project module loads config.
process.env.DEEPWIKI_DATA_DIR ??= ".e2e-data";
console.log(`Data dir: ${process.env.DEEPWIKI_DATA_DIR}`);

const { createGenerationTotals, handleFullGeneration, handleSync } = await import(
	"../src/lib/server/queue/handlers.js"
);
const { createJob, getJob } = await import("../src/lib/server/db/jobs.js");
const { createRepo, getRepoByFullName, updateRepo } = await import("../src/lib/server/db/repos.js");
const { getWikiById, getWikiByRepo, getWikiPages } = await import("../src/lib/server/db/wikis.js");

const progress = (pct: number, message: string) => {
	console.log(`  [${String(pct).padStart(3)}%] ${message}`);
};

const model = argValue("--model");
const totals = createGenerationTotals();
const failures: string[] = [];

function assertThat(condition: boolean, label: string): void {
	if (condition) {
		console.log(`ok   ${label}`);
	} else {
		console.log(`FAIL ${label}`);
		failures.push(label);
	}
}

function summarize(wikiId: number): void {
	const wiki = getWikiById(wikiId);
	const pages = getWikiPages(wikiId);
	const byStatus = pages.reduce<Record<string, number>>((acc, page) => {
		acc[page.status] = (acc[page.status] ?? 0) + 1;
		return acc;
	}, {});
	console.log(`\nWiki #${wikiId} status: ${wiki?.status}; pages: ${JSON.stringify(byStatus)}`);
	console.log(
		`Spend: ${totals.promptTokens} in / ${totals.completionTokens} out tokens, $${totals.cost.toFixed(4)}`,
	);

	assertThat(wiki?.status === "completed", "wiki reached 'completed'");
	assertThat(
		pages.length > 0 && pages.every((page) => page.status === "completed"),
		`all ${pages.length} pages 'completed'`,
	);
	assertThat(
		!pages.some((page) => page.status === "generating"),
		"no page left stuck in 'generating'",
	);
}

if (command === "full") {
	const repo = createRepo({ owner: target.owner, name: target.name, url: target.repoUrl });
	const job = createJob({
		type: "full-generation",
		repo_id: repo.id,
		params: { repoUrl: target.repoUrl, ...(model ? { generationModel: model } : {}) },
	});
	console.log(`Full generation: ${target.repoUrl} (job #${job.id})`);

	try {
		await handleFullGeneration(job, progress, undefined, totals);
	} catch (error) {
		console.error(`\nFull generation failed: ${error instanceof Error ? error.message : error}`);
		console.error("The wiki (if created) is resumable from the UI.");
		process.exit(1);
	}

	const wikiId = getJob(job.id)?.wiki_id;
	if (!wikiId) {
		console.error("FAIL: job completed but no wiki was linked.");
		process.exit(1);
	}
	summarize(wikiId);
} else {
	const repo = getRepoByFullName(`${target.owner}/${target.name}`);
	const wiki = repo ? getWikiByRepo(repo.id) : undefined;
	if (!repo || !wiki) {
		console.error(`No existing wiki for ${target.owner}/${target.name} in this data dir.`);
		console.error(`Run: bun scripts/e2e-smoke.ts full ${targetKey} --yes`);
		process.exit(1);
	}

	console.log(`Rewinding last_commit_sha to ${target.syncBaseSha.slice(0, 7)}`);
	console.log(`  (${target.syncBaseNote})`);
	updateRepo(repo.id, { last_commit_sha: target.syncBaseSha });

	const before = new Map(getWikiPages(wiki.id).map((page) => [page.id, page.updated_at]));
	const job = createJob({
		type: "sync",
		repo_id: repo.id,
		params: {
			owner: target.owner,
			repo: target.name,
			...(model ? { generationModel: model } : {}),
		},
	});
	console.log(`Sync: ${target.owner}/${target.name} (job #${job.id})`);

	try {
		await handleSync(job, progress, undefined, totals);
	} catch (error) {
		console.error(`\nSync failed: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}

	const touched = getWikiPages(wiki.id).filter(
		(page) => before.get(page.id) !== page.updated_at,
	).length;
	console.log(`Pages touched by this sync: ${touched}`);
	summarize(wiki.id);
}

if (failures.length > 0) {
	console.error(`\n${failures.length} assertion(s) failed.`);
	process.exit(1);
}
console.log("\nSmoke passed.");
