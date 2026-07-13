import { describe, expect, test } from "bun:test";
import {
	formatWikiValidationIssues,
	getInvalidCompletedPageErrors,
	validateWikiPages,
} from "$lib/server/queue/wiki-validation.js";
import type { WikiOutline, WikiPage } from "$lib/types.js";

const OUTLINE: WikiOutline = {
	title: "Fixture Wiki",
	description: "Test outline",
	sections: [
		{
			id: "core",
			title: "Core",
			description: "Core pages",
			pages: [
				{
					id: "overview",
					title: "Overview",
					description: "Overview page",
					filePaths: ["src/index.ts"],
				},
				{
					id: "runtime",
					title: "Runtime",
					description: "Runtime page",
					filePaths: ["src/runtime.ts"],
				},
			],
		},
	],
};

function wikiPage(overrides: Partial<WikiPage> = {}): WikiPage {
	return {
		id: 1,
		wiki_id: 1,
		page_id: "overview",
		title: "Overview",
		parent_id: "core",
		sort_order: 0,
		content: "## Overview\n\nVerified repository documentation.",
		diagrams: "[]",
		file_paths: JSON.stringify(["src/index.ts"]),
		status: "completed",
		error_message: null,
		prompt_tokens: 10,
		completion_tokens: 20,
		model: "gpt-5.5",
		generation_time_ms: 100,
		created_at: "2026-01-01 00:00:00",
		updated_at: "2026-01-01 00:00:00",
		...overrides,
	};
}

describe("validateWikiPages", () => {
	test("accepts a completed wiki matching its outline", () => {
		const pages = [
			wikiPage(),
			wikiPage({
				id: 2,
				page_id: "runtime",
				title: "Runtime",
				sort_order: 1,
				content: "## Runtime\n\nRuntime behavior is documented from scanned files.",
				file_paths: JSON.stringify(["src/runtime.ts"]),
			}),
		];

		expect(validateWikiPages({ pages, outline: OUTLINE })).toEqual([]);
	});

	test("reports missing outline pages and page count mismatches", () => {
		const issues = validateWikiPages({ pages: [wikiPage()], outline: OUTLINE });
		expect(issues.map((issue) => issue.code)).toEqual(["page_count_mismatch", "missing_page"]);
	});

	test("full validation rejects a missing row even when every stored row is completed", () => {
		const pages = [wikiPage({ status: "completed" })];
		const issues = validateWikiPages({ pages, outline: OUTLINE });
		expect(issues.some((issue) => issue.code === "missing_page")).toBeTrue();
	});

	test("keeps existing failed-page error wording", () => {
		const issues = validateWikiPages({
			pages: [
				wikiPage({
					status: "failed",
					error_message: "Model output failed validation",
				}),
			],
		});

		expect(formatWikiValidationIssues(issues, 2, "generation")).toBe(
			"1/2 pages failed during generation: Overview",
		);
	});

	test("rejects incomplete and empty completed pages", () => {
		const issues = validateWikiPages({
			pages: [
				wikiPage({ status: "generating" }),
				wikiPage({ id: 2, page_id: "runtime", title: "Runtime", content: "  " }),
			],
		});

		expect(issues.map((issue) => issue.code)).toEqual([
			"page_incomplete",
			"generated_page_invalid",
		]);
		expect(issues[1].detail).toBe("empty_content");
	});

	test("validates only scoped pages during update", () => {
		const issues = validateWikiPages({
			pages: [
				wikiPage({ id: 1, status: "completed" }),
				wikiPage({ id: 2, page_id: "runtime", title: "Runtime", status: "failed" }),
			],
			scopePageDbIds: new Set([1]),
		});

		expect(issues).toEqual([]);
	});

	test("rejects invalid stored diagram JSON", () => {
		const issues = validateWikiPages({
			pages: [wikiPage({ diagrams: "{not-json" })],
		});

		expect(issues.map((issue) => issue.code)).toContain("invalid_diagrams_json");
		expect(getInvalidCompletedPageErrors(issues).get("overview")).toContain(
			"Stored page validation failed",
		);
	});

	test("does not turn missing outline rows into persisted page failures", () => {
		const issues = validateWikiPages({ pages: [wikiPage()], outline: OUTLINE });
		expect(getInvalidCompletedPageErrors(issues).size).toBe(0);
	});

	test("tolerates cosmetic Mermaid issues in stored page content", () => {
		// Display-time sanitization repairs these; failing stored pages over
		// them would contradict the backfill policy and let a sync flip
		// untouched legacy pages to failed.
		const content = [
			"## Artifacts",
			"",
			"```mermaid",
			"flowchart TD",
			'  out["output/<kind>/<id>"]',
			"```",
		].join("\n");
		const issues = validateWikiPages({
			pages: [wikiPage({ content })],
		});

		expect(issues).toEqual([]);
	});

	test("still rejects non-cosmetic issues in stored page content", () => {
		const issues = validateWikiPages({
			pages: [wikiPage({ content: "I cannot access the repository in this run." })],
		});

		expect(issues.map((issue) => issue.code)).toContain("generated_page_invalid");
		expect(issues[0].detail).toContain("cannot access the repository");
	});
});
