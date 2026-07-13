import { describe, expect, test } from "bun:test";
import { enforceDiagramPolicy, normalizeMermaidSignature } from "$lib/server/ai/diagram-policy.js";

function mermaidBlock(body: string): string {
	return `\`\`\`mermaid\n${body}\n\`\`\``;
}

describe("enforceDiagramPolicy", () => {
	test("no mermaid blocks → content unchanged, diagrams empty", () => {
		const content = "# Title\n\nJust text, no diagrams.";
		const result = enforceDiagramPolicy(content);
		expect(result.content).toBe(content);
		expect(result.diagrams).toEqual([]);
	});

	test("single block preserved", () => {
		const block = mermaidBlock("graph TD\n  A --> B");
		const content = `Intro\n\n${block}\n\nOutro`;
		const result = enforceDiagramPolicy(content);
		expect(result.content).toBe(content);
		expect(result.diagrams.length).toBe(1);
	});

	test("two identical blocks → dedupe to one", () => {
		const block = mermaidBlock("graph TD\n  A --> B");
		const content = `One\n\n${block}\n\nTwo\n\n${block}\n\nEnd`;
		const result = enforceDiagramPolicy(content);
		const blockCount = (result.content.match(/```mermaid/g) || []).length;
		expect(blockCount).toBe(1);
		expect(result.diagrams.length).toBe(1);
		expect(result.content).toContain("One");
		expect(result.content).toContain("Two");
		expect(result.content).toContain("End");
	});

	test("near-identical blocks differing only in whitespace/quoting dedupe", () => {
		const a = mermaidBlock('graph TD\n  A["Node"] --> B["Other"]');
		const b = mermaidBlock('graph  TD\n  A[ "node" ]   -->   B[ "Other" ]');
		const content = `${a}\n\nMid\n\n${b}`;
		const result = enforceDiagramPolicy(content);
		const blockCount = (result.content.match(/```mermaid/g) || []).length;
		expect(blockCount).toBe(1);
	});

	test("keeps distinct valid blocks up to the default cap of 5", () => {
		const blocks = ["A", "B", "C", "D", "E", "F"].map((label) =>
			mermaidBlock(`graph TD\n  ${label} --> Sink${label}`),
		);
		const content = blocks.join("\n\n");
		const result = enforceDiagramPolicy(content);
		const blockCount = (result.content.match(/```mermaid/g) || []).length;
		expect(blockCount).toBe(5);
		expect(result.content).toContain("E --> SinkE");
		expect(result.content).not.toContain("F --> SinkF");
		expect(result.diagrams.length).toBe(5);
	});

	test("maxDiagrams override parameter works", () => {
		const b1 = mermaidBlock("graph TD\n  A --> B");
		const b2 = mermaidBlock("sequenceDiagram\n  Alice->>Bob: Hi");
		const content = `${b1}\n\n${b2}`;
		const result = enforceDiagramPolicy(content, 1);
		const blockCount = (result.content.match(/```mermaid/g) || []).length;
		expect(blockCount).toBe(1);
		expect(result.diagrams.length).toBe(1);
	});

	test("block removal preserves surrounding markdown", () => {
		const b1 = mermaidBlock("graph TD\n  A --> B");
		const b2 = mermaidBlock("graph TD\n  A --> B");
		const content = `## Section\n\nSome intro text.\n\n${b1}\n\nAnalysis paragraph.\n\n${b2}\n\n## Next Section`;
		const result = enforceDiagramPolicy(content);
		expect(result.content).toContain("## Section");
		expect(result.content).toContain("Some intro text.");
		expect(result.content).toContain("Analysis paragraph.");
		expect(result.content).toContain("## Next Section");
	});

	test("invalid mermaid block types are downgraded to text fences", () => {
		const valid = mermaidBlock("graph TD\n  A --> B");
		const invalid = mermaidBlock("notAMermaidType\n  A --> B");
		const content = `${valid}\n\n${invalid}`;
		const result = enforceDiagramPolicy(content);
		expect(result.content).toContain("notAMermaidType");
		expect(result.content).toContain("```text");
		expect(result.diagrams.length).toBe(1);
		expect(result.diagrams[0]).toContain("graph TD");
	});

	test("sanitizes angle-bracket placeholders in kept diagrams", () => {
		const block = mermaidBlock(
			'graph TD\n  runner["run"] --> out["output/<kind>/<timestamp>/<prompt>.<format>"]',
		);

		const result = enforceDiagramPolicy(block);

		expect(result.content).not.toContain("<kind>");
		expect(result.content).toContain("output/{kind}/{timestamp}/{prompt}.{format}");
		expect(result.diagrams[0]).toContain("output/{kind}/{timestamp}/{prompt}.{format}");
	});
});

describe("normalizeMermaidSignature", () => {
	test("collapses whitespace", () => {
		const a = normalizeMermaidSignature("graph TD\n  A --> B");
		const b = normalizeMermaidSignature("graph  TD\n    A   -->  B");
		expect(a).toBe(b);
	});

	test("strips quotes from simple alphanumeric labels", () => {
		const a = normalizeMermaidSignature('graph TD\n  A["Node"] --> B');
		const b = normalizeMermaidSignature("graph TD\n  A[node] --> B");
		expect(a).toBe(b);
	});

	test("distinct diagrams produce distinct signatures", () => {
		const a = normalizeMermaidSignature("graph TD\n  A --> B");
		const b = normalizeMermaidSignature("graph TD\n  A --> C");
		expect(a).not.toBe(b);
	});
});

describe("fence-aware block detection", () => {
	test("quoted mermaid fences inside code blocks are not treated as diagrams", () => {
		// A page documenting mermaid handling: quoted example inside a
		// quadruple fence, plus three real diagrams.
		const quoted = [
			"The viewer splits on mermaid fences, for example:",
			"",
			"````md",
			"```mermaid",
			"graph TD",
			"    Quoted --> Example",
			"```",
			"````",
		].join("\n");
		const real = (label: string) =>
			`\`\`\`mermaid\ngraph TD\n    ${label} --> Sink${label}\n\`\`\``;
		const content = `${quoted}\n\n${real("A")}\n\n${real("B")}\n\n${real("C")}`;

		const result = enforceDiagramPolicy(content);
		// The quoted example is untouched and never counted as a real diagram.
		expect(result.content).toContain("Quoted --> Example");
		expect(result.content).toContain("````md");
		expect(result.diagrams).toHaveLength(3);
		expect(result.content).toContain("C --> SinkC");
	});

	test("inline code span mentions of mermaid fences are ignored", () => {
		const content =
			"The policy scans for ` ```mermaid ` fences.\n\n" +
			"```ts\nconst re = /```mermaid\\n([\\s\\S]*?)```/g;\n```";
		const result = enforceDiagramPolicy(content);
		expect(result.content).toBe(content);
		expect(result.diagrams).toEqual([]);
	});
});
