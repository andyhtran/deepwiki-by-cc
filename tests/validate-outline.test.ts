import { describe, expect, test } from "bun:test";
import {
	buildOutlineSchema,
	buildOutlineSummaryWithLinks,
	clampOutlineToLimits,
	parseOutlineResponse,
	validateOutline,
} from "$lib/server/ai/generator.js";
import { getOutlineScaleLimits } from "$lib/server/prompts/outline.js";
import type { WikiOutline } from "$lib/types.js";

const validOutline: WikiOutline = {
	title: "Test Wiki",
	description: "A test wiki",
	sections: [
		{
			id: "overview",
			title: "Overview",
			description: "Project overview",
			pages: [
				{
					id: "intro",
					title: "Introduction",
					description: "Getting started",
					filePaths: ["README.md"],
				},
			],
		},
	],
};

describe("validateOutline", () => {
	test("accepts a valid outline", () => {
		expect(() => validateOutline(validOutline)).not.toThrow();
	});

	test("throws when outline is not an object", () => {
		expect(() => validateOutline(null as any)).toThrow("Invalid outline object");
	});

	test("throws when title is missing", () => {
		const outline = { ...validOutline, title: "" };
		expect(() => validateOutline(outline)).toThrow("missing title");
	});

	test("throws when description is missing", () => {
		const outline = { ...validOutline, description: "" };
		expect(() => validateOutline(outline)).toThrow("missing description");
	});

	test("throws when sections is not an array", () => {
		const outline = { ...validOutline, sections: "not-array" } as any;
		expect(() => validateOutline(outline)).toThrow("missing sections array");
	});

	test("throws when sections is missing", () => {
		const outline = { title: "Test", description: "desc" } as any;
		expect(() => validateOutline(outline)).toThrow("missing sections array");
	});

	test("throws when section is not an object", () => {
		const outline = { ...validOutline, sections: [null] } as any;
		expect(() => validateOutline(outline)).toThrow("Invalid section");
	});

	test("throws when section is missing id", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [{ id: "", title: "Section", description: "desc", pages: [] }],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid section");
	});

	test("throws when section is missing title", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [{ id: "s1", title: "", description: "desc", pages: [] }],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid section");
	});

	test("throws when section is missing description", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [{ id: "s1", title: "Section", description: "", pages: [] }],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid section");
	});

	test("throws when section pages is not an array", () => {
		const outline = {
			...validOutline,
			sections: [{ id: "s1", title: "Section", description: "desc", pages: "not-array" }],
		} as any;
		expect(() => validateOutline(outline)).toThrow("missing pages array");
	});

	test("throws when page is not an object", () => {
		const outline = {
			...validOutline,
			sections: [{ id: "s1", title: "Section", description: "desc", pages: [null] }],
		} as any;
		expect(() => validateOutline(outline)).toThrow("Invalid page");
	});

	test("throws when page is missing id", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [{ id: "", title: "Page", description: "desc", filePaths: [] }],
				},
			],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid page");
	});

	test("throws when page is missing title", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [{ id: "p1", title: "", description: "desc", filePaths: [] }],
				},
			],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid page");
	});

	test("throws when page is missing description", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [{ id: "p1", title: "Page", description: "", filePaths: [] }],
				},
			],
		};
		expect(() => validateOutline(outline)).toThrow("Invalid page");
	});

	test("throws when page filePaths is missing", () => {
		const outline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [{ id: "p1", title: "Page", description: "desc" }],
				},
			],
		} as any;
		expect(() => validateOutline(outline)).toThrow("missing filePaths string array");
	});

	test("throws when page filePaths contains non-string values", () => {
		const outline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [{ id: "p1", title: "Page", description: "desc", filePaths: ["src/a.ts", 1] }],
				},
			],
		} as any;
		expect(() => validateOutline(outline)).toThrow("missing filePaths string array");
	});

	test("throws when page diagrams is not an allowed string array", () => {
		const outline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "Section",
					description: "desc",
					pages: [
						{
							id: "p1",
							title: "Page",
							description: "desc",
							filePaths: [],
							diagrams: ["flow", "timeline"],
						},
					],
				},
			],
		} as any;
		expect(() => validateOutline(outline)).toThrow("invalid diagrams array");
	});

	test("rejects outline with empty sections array", () => {
		const outline: WikiOutline = { ...validOutline, sections: [] };
		expect(() => validateOutline(outline)).toThrow("no sections");
	});

	test("rejects section with empty pages array", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [{ id: "s1", title: "Section", description: "desc", pages: [] }],
		};
		expect(() => validateOutline(outline)).toThrow("has no pages");
	});

	test("rejects duplicate section ids", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "dup",
					title: "One",
					description: "desc",
					pages: [{ id: "p1", title: "A", description: "d", filePaths: [] }],
				},
				{
					id: "dup",
					title: "Two",
					description: "desc",
					pages: [{ id: "p2", title: "B", description: "d", filePaths: [] }],
				},
			],
		};
		expect(() => validateOutline(outline)).toThrow("Duplicate section id");
	});

	test("rejects duplicate page ids across sections", () => {
		const outline: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "One",
					description: "desc",
					pages: [{ id: "dup", title: "A", description: "d", filePaths: [] }],
				},
				{
					id: "s2",
					title: "Two",
					description: "desc",
					pages: [{ id: "dup", title: "B", description: "d", filePaths: [] }],
				},
			],
		};
		expect(() => validateOutline(outline)).toThrow("Duplicate page id");
	});

	test("applies repository-scale section and page limits", () => {
		const smallLimits = getOutlineScaleLimits(5);
		const schema = buildOutlineSchema(smallLimits);
		expect(schema.properties.sections.maxItems).toBe(1);
		expect(schema.properties.sections.items.properties.pages.maxItems).toBe(3);

		const oversized: WikiOutline = {
			...validOutline,
			sections: [validOutline.sections[0], { ...validOutline.sections[0], id: "extra" }],
		};
		expect(() => validateOutline(oversized, smallLimits)).toThrow("too many sections");
	});

	test("caps the largest repository outline at the prompt's 32-page ceiling", () => {
		const largeLimits = getOutlineScaleLimits(1000);
		expect(largeLimits).toEqual({
			maxSections: 8,
			maxPagesPerSection: 4,
			maxTotalPages: 32,
		});
		expect(buildOutlineSchema(largeLimits).properties.sections.maxItems).toBe(8);
	});

	test("every tier's total equals sections × pages so clamping enforces it", () => {
		for (const fileCount of [1, 5, 6, 20, 21, 50, 51, 1000]) {
			const limits = getOutlineScaleLimits(fileCount);
			expect(limits.maxTotalPages).toBe(limits.maxSections * limits.maxPagesPerSection);
		}
	});
});

describe("parseOutlineResponse", () => {
	test("prefers structured output over raw text", () => {
		const result = parseOutlineResponse({
			text: "{not valid json",
			structuredOutput: validOutline,
		});
		expect(result).toEqual(validOutline);
	});

	test("falls back to parsing raw text when structured output is absent", () => {
		const result = parseOutlineResponse({
			text: `Here is the outline:\n${JSON.stringify(validOutline)}\nDone.`,
		});
		expect(result).toEqual(validOutline);
	});

	test("keeps the existing parse error for malformed raw text", () => {
		expect(() => parseOutlineResponse({ text: "{not valid json" })).toThrow(
			"Failed to parse outline JSON",
		);
	});

	test("clamps overshoot instead of failing when no schema enforced the caps", () => {
		const limits = getOutlineScaleLimits(3); // maxSections 1, maxPagesPerSection 3
		const oversized = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "S1",
					description: "d",
					pages: [1, 2, 3, 4].map((n) => ({
						id: `s1p${n}`,
						title: `Page ${n}`,
						description: "d",
						filePaths: [],
					})),
				},
				{
					id: "s2",
					title: "S2",
					description: "d",
					pages: [{ id: "s2p1", title: "Extra", description: "d", filePaths: [] }],
				},
			],
		};

		const parsed = parseOutlineResponse({ text: JSON.stringify(oversized) }, limits);
		expect(parsed.sections.length).toBe(1);
		expect(parsed.sections[0].pages.map((p) => p.id)).toEqual(["s1p1", "s1p2", "s1p3"]);
	});
});

describe("clampOutlineToLimits", () => {
	const limits = getOutlineScaleLimits(3); // maxSections 1, maxPagesPerSection 3

	test("returns the outline unchanged when within limits", () => {
		expect(clampOutlineToLimits(validOutline, limits)).toBe(validOutline);
	});

	test("drops trailing sections and pages beyond the limits", () => {
		const oversized: WikiOutline = {
			...validOutline,
			sections: [
				{
					id: "s1",
					title: "S1",
					description: "d",
					pages: [
						{ id: "p1", title: "P1", description: "d", filePaths: [] },
						{ id: "p2", title: "P2", description: "d", filePaths: [] },
						{ id: "p3", title: "P3", description: "d", filePaths: [] },
						{ id: "p4", title: "P4", description: "d", filePaths: [] },
					],
				},
				{
					id: "s2",
					title: "S2",
					description: "d",
					pages: [{ id: "p5", title: "P5", description: "d", filePaths: [] }],
				},
			],
		};

		const clamped = clampOutlineToLimits(oversized, limits);
		expect(clamped.sections.length).toBe(1);
		expect(clamped.sections[0].pages.length).toBe(3);
		// The input outline is never mutated.
		expect(oversized.sections.length).toBe(2);
		expect(oversized.sections[0].pages.length).toBe(4);
	});

	test("passes malformed outlines through for validateOutline to report", () => {
		const malformed = { title: "x", description: "y", sections: "nope" } as unknown as WikiOutline;
		expect(clampOutlineToLimits(malformed, limits)).toBe(malformed);
	});
});

describe("buildOutlineSchema strictness", () => {
	test("requires all page keys expected by strict schema providers", () => {
		const schema = buildOutlineSchema(getOutlineScaleLimits(1000));
		const expectAllPropertiesRequired = (node: any) => {
			expect([...node.required].sort()).toEqual(Object.keys(node.properties).sort());
		};
		const sectionSchema = (schema.properties.sections as any).items;
		const pageSchema = sectionSchema.properties.pages.items;

		expectAllPropertiesRequired(schema);
		expectAllPropertiesRequired(sectionSchema);
		expectAllPropertiesRequired(pageSchema);
		expect(pageSchema.required).toEqual(["id", "title", "description", "filePaths", "diagrams"]);
		expect(pageSchema.additionalProperties).toBe(false);
	});
});

describe("buildOutlineSummaryWithLinks", () => {
	test("numbers entries and appends each page's wiki path", () => {
		const result = buildOutlineSummaryWithLinks(validOutline, "acme/widget");
		expect(result).toContain("**1. Overview**");
		expect(result).toContain("- 1.1 Introduction: Getting started");
		expect(result).toContain("(path: /acme/widget/1.1-introduction)");
	});

	test("omits paths when the repo name is not owner/name shaped", () => {
		const result = buildOutlineSummaryWithLinks(validOutline, "just-a-name");
		expect(result).toContain("- 1.1 Introduction: Getting started");
		expect(result).not.toContain("(path:");
	});
});
