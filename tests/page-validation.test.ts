import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { enforceDiagramPolicy } from "$lib/server/ai/diagram-policy.js";
import {
	assertNoAgenticInfrastructureFailure,
	extractReportedFailure,
	validateGeneratedPage,
} from "$lib/server/ai/page-validation.js";

const FIXTURE_DIR = join(dirname(new URL(import.meta.url).pathname), "fixtures/generated-output");

function fixture(name: string): string {
	return readFileSync(join(FIXTURE_DIR, name), "utf-8");
}

describe("extractReportedFailure", () => {
	test("extracts the reason from a sentinel-only final message", () => {
		expect(extractReportedFailure("GENERATION_FAILED: repo checkout is unreadable\n")).toBe(
			"repo checkout is unreadable",
		);
	});

	test("falls back to a placeholder when the sentinel has no reason", () => {
		expect(extractReportedFailure("GENERATION_FAILED:")).toBe("no reason given");
	});

	test("ignores normal page markdown", () => {
		expect(extractReportedFailure("## Overview\n\nGENERATION_FAILED: quoted mid-page")).toBeNull();
	});
});

describe("agentic output fixtures", () => {
	for (const name of ["infra-bwrap.md", "infra-blocked-repo-read.md"]) {
		test(`rejects ${name}`, () => {
			expect(() => assertNoAgenticInfrastructureFailure(fixture(name), name)).toThrow(
				"failed to inspect repository",
			);
		});
	}

	test("allows normal documentation about parser limitations", () => {
		expect(() =>
			assertNoAgenticInfrastructureFailure(fixture("normal-parser-limitation.md"), "page"),
		).not.toThrow();
	});

	test("allows docs describing skipped unreadable files near environment prose", () => {
		const content = [
			"## Scanner",
			"",
			"Repository files that cannot be read (binary or oversized) are skipped during scanning.",
			"Environment variables configure the scan concurrency and file-size cutoff.",
		].join("\n");

		expect(() => assertNoAgenticInfrastructureFailure(content, "page")).not.toThrow();
	});

	test("allows a long doc that quotes a bwrap error only inside a code block", () => {
		const prose = "This page documents the sandbox configuration in detail. ".repeat(90);
		const content = [
			"## Sandbox",
			"",
			prose,
			"",
			"When user namespaces are blocked you may see this in the logs:",
			"",
			"```text",
			"bwrap: No permissions to create a new namespace",
			"```",
		].join("\n");

		expect(() => assertNoAgenticInfrastructureFailure(content, "page")).not.toThrow();
		expect(validateGeneratedPage({ title: "Sandbox", content }).map((i) => i.code)).not.toContain(
			"agentic_infra_failure",
		);
	});

	test("allows a short troubleshooting page that quotes bwrap only inside a code block", () => {
		const content = [
			"## Troubleshooting",
			"",
			"This log can appear during setup:",
			"",
			"```text",
			"bwrap: No permissions to create a new namespace",
			"```",
		].join("\n");

		expect(
			validateGeneratedPage({ title: "Troubleshooting", content }).map((issue) => issue.code),
		).not.toContain("agentic_infra_failure");
	});

	test("allows troubleshooting prose about a runner being unable to access a repository", () => {
		const content = [
			"## Troubleshooting",
			"",
			"When a runner is unable to access the repository, verify the host namespace settings.",
			"The diagnostic output can include:",
			"",
			"```text",
			"bwrap: No permissions to create a new namespace",
			"```",
		].join("\n");

		expect(
			validateGeneratedPage({ title: "Troubleshooting", content }).map((issue) => issue.code),
		).not.toContain("agentic_infra_failure");
	});

	test("allows a long doc that quotes a refusal only inside a blockquote", () => {
		const prose = "The generator explores the repository checkout to ground each page. ".repeat(90);
		const content = [
			"## Generation",
			"",
			prose,
			"",
			"> I cannot access the repository — an example refusal the validator rejects.",
			"",
			prose,
		].join("\n");

		expect(
			validateGeneratedPage({ title: "Generation", content }).map((i) => i.code),
		).not.toContain("agentic_refusal");
	});
});

describe("validateGeneratedPage", () => {
	test("rejects generic repository access refusal prose", () => {
		const issues = validateGeneratedPage({
			title: "Overview",
			content: fixture("agent-refusal.md"),
		});
		expect(issues.map((issue) => issue.code)).toContain("agentic_refusal");
	});

	test("rejects empty generated pages", () => {
		const issues = validateGeneratedPage({ title: "Empty", content: "" });
		expect(issues).toContainEqual({
			code: "empty_content",
			message: "Generated page content is empty",
		});
	});

	test("rejects unresolved source file references", () => {
		const issues = validateGeneratedPage({
			title: "Sources",
			content: "## Sources\n\nVerified from repository files.",
			repoFiles: ["src/index.ts"],
			sourceFilePaths: ["src/index.ts", "src/missing.ts"],
		});
		expect(issues).toContainEqual({
			code: "unresolved_source_file",
			message: "Page references a source file that is not in the repository scan",
			detail: "src/missing.ts",
		});
	});

	test("flags unsanitized Mermaid placeholders from fixtures", () => {
		const issues = validateGeneratedPage({
			title: "Artifacts",
			content: fixture("mermaid-angle-placeholder.md"),
		});
		expect(issues.map((issue) => issue.code)).toContain("unsanitized_mermaid_placeholder");
	});

	test("accepts the Mermaid placeholder fixture after diagram policy is applied", () => {
		const policy = enforceDiagramPolicy(fixture("mermaid-angle-placeholder.md"));
		const issues = validateGeneratedPage({
			title: "Artifacts",
			content: policy.content,
			diagrams: policy.diagrams,
		});
		expect(policy.content).toContain("output/{kind}/{id}/{format}");
		expect(issues).toEqual([]);
	});

	test("accepts classDiagram annotations and <br> label breaks as valid mermaid", () => {
		const content = [
			"## Model",
			"",
			"```mermaid",
			"classDiagram",
			"  class Store {",
			"    <<interface>>",
			"  }",
			"```",
			"",
			"```mermaid",
			"flowchart TD",
			'  a["line one<br>line two"] --> b',
			"```",
		].join("\n");

		expect(validateGeneratedPage({ title: "Model", content })).toEqual([]);
	});
});
