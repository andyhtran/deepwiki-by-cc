import { describe, expect, test } from "bun:test";
import { buildOutlinePrompt } from "$lib/server/prompts/outline.js";
import { buildPagePrompt } from "$lib/server/prompts/page.js";
import { buildUpdatePrompt, NO_CHANGES_SENTINEL } from "$lib/server/prompts/update.js";

describe("buildOutlinePrompt", () => {
	const baseParams = {
		repoName: "acme/widget",
		fileTree: "src/\n  index.ts\n  utils.ts",
		readme: "# Widget\nA widget library.",
		fileCount: 2,
		languages: ["typescript"],
	};

	test("includes repo name", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("acme/widget");
	});

	test("includes file tree", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("src/\n  index.ts\n  utils.ts");
	});

	test("includes file count", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("2 files");
	});

	test("includes readme when present", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("### README");
		expect(prompt).toContain("A widget library.");
	});

	test("excludes readme section when null", () => {
		const prompt = buildOutlinePrompt({ ...baseParams, readme: null });
		expect(prompt).not.toContain("### README");
	});

	test("includes languages", () => {
		const prompt = buildOutlinePrompt({
			...baseParams,
			languages: ["typescript", "python"],
		});
		expect(prompt).toContain("typescript, python");
	});

	test("includes JSON format instructions", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain('"sections"');
		expect(prompt).toContain('"filePaths"');
		expect(prompt).toContain("Return ONLY the JSON object");
	});

	test("keeps Overview-first instruction", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain('The FIRST section is always "Overview"');
	});

	test("describes the canonical structure arc", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("Architecture Overview");
		expect(prompt).toContain("Glossary");
		expect(prompt).toContain("ordered by runtime flow");
		expect(prompt).toContain("Do NOT put numbers in section or page titles");
	});

	test("uses neutral evidence wording for code-vs-docs", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).toContain("observable behavior in the source");
		expect(prompt).toContain("supporting context");
	});

	test("omits leak-prone phrasing about source of truth / trust hierarchy", () => {
		const prompt = buildOutlinePrompt(baseParams);
		expect(prompt).not.toContain("Source-trust hierarchy");
		expect(prompt).not.toContain("source of truth");
		expect(prompt).not.toContain("trust the code");
		expect(prompt).not.toContain("Code First");
	});
});

describe("buildPagePrompt", () => {
	const baseParams = {
		repoName: "acme/widget",
		pageTitle: "Architecture Overview",
		pageDescription: "Explains the high-level architecture",
		sectionTitle: "Overview",
		seedFilePaths: ["src/index.ts", "src/utils.ts"],
		suggestedDiagrams: ["architecture", "flow"],
		outline: "- Overview\n  - Architecture Overview",
		isSectionOverview: false,
		outputMode: "schema" as const,
	};

	test("schema mode omits the final-message protocol", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).not.toContain("FINAL message");
	});

	test("final-message mode instructs bare-markdown output", () => {
		const prompt = buildPagePrompt({ ...baseParams, outputMode: "final-message" });
		expect(prompt).toContain("FINAL message must be ONLY the wiki page markdown");
	});

	test("includes section and page title", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("**Section**: Overview");
		expect(prompt).toContain("**Page**: Architecture Overview");
	});

	test("includes page description and repo name", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("Explains the high-level architecture");
		expect(prompt).toContain("acme/widget");
	});

	test("lists seed files and frames them as starting points", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("- src/index.ts");
		expect(prompt).toContain("- src/utils.ts");
		expect(prompt).toContain("starting points, not boundaries");
	});

	test("instructs exploration with read-only tools", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("file-reading and search tools");
		expect(prompt).toContain("follow imports");
		expect(prompt).toContain("callers and consumers");
	});

	test("handles empty seed file list", () => {
		const prompt = buildPagePrompt({ ...baseParams, seedFilePaths: [] });
		expect(prompt).toContain("discover the relevant files yourself");
	});

	test("includes diagram instructions when diagrams suggested", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("architecture, flow");
		expect(prompt).toContain("Mermaid diagrams");
		expect(prompt).toContain("```mermaid");
	});

	test("keeps diagram guidance even without suggestions, minus the suggestion line", () => {
		const prompt = buildPagePrompt({ ...baseParams, suggestedDiagrams: [] });
		expect(prompt).toContain("## Diagrams");
		expect(prompt).toContain("```mermaid");
		expect(prompt).not.toContain("Suggested types for this page");
	});

	test("defines the line-range citation contract", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("## Citations");
		expect(prompt).toContain("Sources line");
		expect(prompt).toContain("#L<startLine>-L<endLine>");
		expect(prompt).toContain("never guess them");
	});

	test("prefers citations over quoted code and forbids summary sections", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("Only quote a code snippet");
		expect(prompt).toContain("Do not add a summary or conclusion section");
	});

	test("instructs scannable layering and guards against inferred values", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("at-a-glance element");
		expect(prompt).toContain("one-sentence takeaway");
		expect(prompt).toContain("Compress narration, never information");
		expect(prompt).toContain("never infer a value from what would be sensible design");
	});

	test("section overview page acts as a hub with the component map and child links", () => {
		const prompt = buildPagePrompt({ ...baseParams, isSectionOverview: true });
		expect(prompt).toContain("This page is its section's overview");
		expect(prompt).toContain("linking each of the section's other pages");
		expect(prompt).not.toContain("Do NOT open with the section's component map");
	});

	test("child pages vary the opener and never repeat the section's component map", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("Do NOT open with the section's component map");
		expect(prompt).toContain("tell what kind of page this is from its first visual element");
		expect(prompt).not.toContain("This page is its section's overview");
	});

	test("guides element selection by content type", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("## Structural Elements");
		expect(prompt).toContain("Never present sequential behavior as a table");
		expect(prompt).toContain("Tailor column headers to the content");
		expect(prompt).toContain("pair a relationship diagram with a field table");
	});

	test("enforces table hygiene: no citations in cells, small tables", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("2-4 columns");
		expect(prompt).toContain("by symbol only");
		expect(prompt).toContain("never as file:line citations");
	});

	test("includes outline context", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("- Overview\n  - Architecture Overview");
	});

	test("uses neutral wording for docs-vs-code and forbids meta headings", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).toContain("describe what the code actually does");
		expect(prompt).toContain("documentation methodology or prompt policy");
		expect(prompt).toContain("Code First");
		expect(prompt).toContain("Source of Truth");
	});

	test("omits leak-prone 'prefer the code' / 'source of truth' phrasing", () => {
		const prompt = buildPagePrompt(baseParams);
		expect(prompt).not.toContain("prefer the code");
		expect(prompt).not.toContain("source of truth");
		expect(prompt).not.toContain("Trust Hierarchy:");
	});
});

describe("buildUpdatePrompt", () => {
	const baseParams = {
		repoName: "acme/widget",
		changeTitle: "Add caching layer",
		changeDescription: "This adds Redis caching to the API endpoints.",
		changeDiff: `diff --git a/src/cache.ts b/src/cache.ts
+import Redis from 'ioredis';
+const redis = new Redis();`,
		currentPageContent: "# Architecture\n\nThe system uses a simple request/response model.",
		pageTitle: "Architecture Overview",
		seedFilePaths: ["src/cache.ts", "src/api.ts"],
		outline: "- Overview\n  - Architecture Overview",
		outputMode: "schema" as const,
	};

	test("includes change title and description", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("Add caching layer");
		expect(prompt).toContain("Redis caching to the API endpoints");
	});

	test("includes diff in code block", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("```diff");
		expect(prompt).toContain("+import Redis from 'ioredis'");
	});

	test("includes current page content and title", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("simple request/response model");
		expect(prompt).toContain("## Current Wiki Page: Architecture Overview");
	});

	test("lists the page's source files as exploration seeds", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("- src/cache.ts");
		expect(prompt).toContain("- src/api.ts");
	});

	test("instructs agentic verification against the checkout", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("the diff shows the delta, the checkout is the truth");
		expect(prompt).toContain("Re-verify the page's existing claims");
	});

	test("schema mode includes noChangesNeeded instructions", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("noChangesNeeded");
		expect(prompt).not.toContain(NO_CHANGES_SENTINEL);
	});

	test("final-message mode uses the sentinel instead of the schema", () => {
		const prompt = buildUpdatePrompt({ ...baseParams, outputMode: "final-message" });
		expect(prompt).toContain(NO_CHANGES_SENTINEL);
		expect(prompt).not.toContain("noChangesNeeded");
	});

	test("truncates diff at 50K chars", () => {
		const longDiff = "x".repeat(60_000);
		const prompt = buildUpdatePrompt({ ...baseParams, changeDiff: longDiff });
		const diffMatch = prompt.match(/```diff\n([\s\S]*?)```/);
		expect(diffMatch).toBeDefined();
		expect(diffMatch![1].length).toBeLessThanOrEqual(50_001);
	});

	test("includes repo name", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("acme/widget");
	});

	test("forbids methodology/meta headings", () => {
		const prompt = buildUpdatePrompt(baseParams);
		expect(prompt).toContain("documentation methodology or prompt policy");
		expect(prompt).toContain("Code First");
		expect(prompt).toContain("Trust Hierarchy");
	});
});
