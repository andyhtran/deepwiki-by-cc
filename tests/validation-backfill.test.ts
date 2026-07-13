import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { backfillPageValidation, classifyLegacyPage } from "$lib/server/db/validation-backfill.js";

// bun:sqlite is call-compatible with better-sqlite3 for prepare/get/all/run,
// mirroring how the runtime db layer substitutes drivers under Bun.
let db: Database;

function setupDb(): Database {
	const d = new Database(":memory:");
	const schema = readFileSync(
		join(dirname(new URL(import.meta.url).pathname), "../src/lib/server/db/schema.sql"),
		"utf-8",
	);
	for (const stmt of schema
		.split(";")
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && !s.startsWith("PRAGMA"))) {
		d.exec(`${stmt};`);
	}
	return d;
}

function createWiki(status = "completed"): number {
	const row = db
		.prepare(
			`INSERT INTO wikis (title, structure, model, status) VALUES ('W', '{}', 'm', ?) RETURNING id`,
		)
		.get(status) as { id: number };
	return row.id;
}

function createPage(
	wikiId: number,
	pageId: string,
	content: string | null,
	status = "completed",
): number {
	const row = db
		.prepare(
			`INSERT INTO wiki_pages (wiki_id, page_id, title, content, status)
			 VALUES (?, ?, ?, ?, ?) RETURNING id`,
		)
		.get(wikiId, pageId, `Page ${pageId}`, content, status) as { id: number };
	return row.id;
}

beforeEach(() => {
	db = setupDb();
});

describe("classifyLegacyPage", () => {
	test("flags empty content", () => {
		expect(classifyLegacyPage(null)).toBe("empty content");
		expect(classifyLegacyPage("   ")).toBe("empty content");
	});

	test("flags bwrap infrastructure failures", () => {
		const content = "```text\nbwrap: No permissions to create a new namespace\n```";
		expect(classifyLegacyPage(content)).toContain("repository inspection failed");
	});

	test("flags agent refusal prose", () => {
		const content = "I cannot access the repository files in this session.";
		expect(classifyLegacyPage(content)).toContain("agent refusal prose");
	});

	test("passes normal documentation", () => {
		expect(classifyLegacyPage("## Overview\n\nThe server scans repository files.")).toBeNull();
	});

	test("passes a long page that only quotes bwrap inside a code fence", () => {
		const prose = "The sandbox relies on unprivileged user namespaces. ".repeat(90);
		const content = `## Sandbox\n\n${prose}\n\n\`\`\`text\nbwrap: No permissions to create a new namespace\n\`\`\``;
		expect(classifyLegacyPage(content)).toBeNull();
	});

	test("passes a short troubleshooting page that quotes bwrap inside a code fence", () => {
		const content =
			"## Troubleshooting\n\nThis log can appear during setup:\n\n```text\nbwrap: No permissions to create a new namespace\n```";
		expect(classifyLegacyPage(content)).toBeNull();
	});
});

describe("backfillPageValidation", () => {
	test("flags bad pages and downgrades their completed wikis", () => {
		const goodWiki = createWiki();
		createPage(goodWiki, "a", "## Fine\n\nNormal docs.");

		const badWiki = createWiki();
		createPage(badWiki, "a", "## Fine\n\nNormal docs.");
		const badPage = createPage(badWiki, "b", "bwrap: No permissions to create a new namespace");

		const result = backfillPageValidation(db as unknown as BetterSqlite3.Database);

		expect(result.pagesFlagged).toBe(1);
		expect(result.wikisFlagged).toBe(1);

		const page = db
			.prepare("SELECT status, error_message, content FROM wiki_pages WHERE id = ?")
			.get(badPage) as { status: string; error_message: string; content: string };
		expect(page.status).toBe("failed");
		expect(page.error_message).toContain("validation backfill");
		expect(page.content).toContain("bwrap");

		const statuses = db.prepare("SELECT id, status FROM wikis ORDER BY id").all() as {
			id: number;
			status: string;
		}[];
		expect(statuses.find((w) => w.id === goodWiki)?.status).toBe("completed");
		expect(statuses.find((w) => w.id === badWiki)?.status).toBe("failed");
	});

	test("downgrades completed wikis that already hold failed pages", () => {
		const wiki = createWiki();
		createPage(wiki, "a", "## Fine\n\nNormal docs.");
		createPage(wiki, "b", null, "failed");

		const result = backfillPageValidation(db as unknown as BetterSqlite3.Database);

		expect(result.pagesFlagged).toBe(0);
		expect(result.wikisFlagged).toBe(1);
	});

	test("leaves failed wikis and healthy completed wikis untouched", () => {
		const failedWiki = createWiki("failed");
		createPage(failedWiki, "a", null, "failed");
		const healthy = createWiki();
		createPage(healthy, "a", "## Good page");

		const result = backfillPageValidation(db as unknown as BetterSqlite3.Database);

		expect(result.pagesFlagged).toBe(0);
		expect(result.wikisFlagged).toBe(0);
		const wiki = db.prepare("SELECT status FROM wikis WHERE id = ?").get(healthy) as {
			status: string;
		};
		expect(wiki.status).toBe("completed");
	});

	test("flags empty completed pages", () => {
		const wiki = createWiki();
		createPage(wiki, "a", "   ");

		const result = backfillPageValidation(db as unknown as BetterSqlite3.Database);

		expect(result.pagesFlagged).toBe(1);
		expect(result.wikisFlagged).toBe(1);
	});

	test("leaves a long completed page that merely documents bwrap untouched", () => {
		const wiki = createWiki();
		const prose = "This page documents the sandbox configuration in detail. ".repeat(90);
		createPage(
			wiki,
			"a",
			`## Sandbox\n\n${prose}\n\n\`\`\`text\nbwrap: No permissions to create a new namespace\n\`\`\``,
		);

		const result = backfillPageValidation(db as unknown as BetterSqlite3.Database);

		expect(result.pagesFlagged).toBe(0);
		expect(result.wikisFlagged).toBe(0);
		const status = db.prepare("SELECT status FROM wikis WHERE id = ?").get(wiki) as {
			status: string;
		};
		expect(status.status).toBe("completed");
	});
});
