import { describe, expect, test } from "bun:test";
import { sanitizeMermaid } from "$lib/mermaid-sanitize.js";

describe("sanitizeMermaid", () => {
	test("normalizes quoted flowchart shape labels", () => {
		const diagram = [
			"flowchart TD",
			'  clip --> model{ "Selected model" }',
			'  model --> parakeet["FluidAudio Parakeet"]',
		].join("\n");

		expect(sanitizeMermaid(diagram)).toContain('clip --> model{"Selected model"}');
	});

	test("normalizes triple sequence arrows", () => {
		const diagram = ["sequenceDiagram", "  Alice->>>Bob: Hi"].join("\n");

		expect(sanitizeMermaid(diagram)).toContain("Alice->>Bob: Hi");
	});

	test("quotes punctuation in unquoted bracket labels", () => {
		const diagram = ["flowchart TD", "  A[Type: Value] --> B"].join("\n");

		expect(sanitizeMermaid(diagram)).toContain('A["Type: Value"] --> B');
	});

	test("replaces angle-bracket placeholders in labels", () => {
		const diagram = [
			"flowchart TD",
			'  output["output/<kind>/queued/<plan-id>/"] --> next["<format> writer"]',
		].join("\n");

		const sanitized = sanitizeMermaid(diagram);
		expect(sanitized).not.toContain("<kind>");
		expect(sanitized).toContain("output/{kind}/queued/{plan-id}/");
		expect(sanitized).toContain("{format} writer");
	});

	test("preserves classDiagram annotations and rewrites generics to tildes", () => {
		const diagram = [
			"classDiagram",
			"  class Store {",
			"    <<interface>>",
			"    +List<string> items",
			"  }",
		].join("\n");

		const sanitized = sanitizeMermaid(diagram);
		expect(sanitized).toContain("<<interface>>");
		expect(sanitized).toContain("+List~string~ items");
	});

	test("preserves <br> line breaks in labels", () => {
		const diagram = ["flowchart TD", '  a["line one<br>line two"] --> b["done<br/>ok"]'].join("\n");

		const sanitized = sanitizeMermaid(diagram);
		expect(sanitized).toContain("line one<br>line two");
		expect(sanitized).toContain("done<br/>ok");
	});

	test("preserves inline formatting tags instead of mangling them into placeholders", () => {
		const diagram = [
			"flowchart TD",
			'  a["<b>Build</b>"] --> c["<i>Ship</i>"] --> d["<span>Verify</span>"]',
		].join("\n");

		const sanitized = sanitizeMermaid(diagram);
		expect(sanitized).toContain("<b>Build</b>");
		expect(sanitized).toContain("<i>Ship</i>");
		expect(sanitized).toContain("<span>Verify</span>");
		// A real placeholder in the same diagram is still rewritten.
		const withPlaceholder = sanitizeMermaid('flowchart TD\n  a["<b>x</b> <plan-id>"]');
		expect(withPlaceholder).toContain("<b>x</b>");
		expect(withPlaceholder).toContain("{plan-id}");
	});
});
