export interface OutlineScaleLimits {
	maxSections: number;
	maxPagesPerSection: number;
	maxTotalPages: number;
}

// maxTotalPages must equal maxSections × maxPagesPerSection: the outline
// clamp trims per-section only, and relies on that product to guarantee the
// total limit can never be exceeded after clamping.
export function getOutlineScaleLimits(fileCount: number): OutlineScaleLimits {
	if (fileCount <= 5) {
		return { maxSections: 1, maxPagesPerSection: 3, maxTotalPages: 3 };
	}
	if (fileCount <= 20) {
		return { maxSections: 4, maxPagesPerSection: 3, maxTotalPages: 12 };
	}
	if (fileCount <= 50) {
		return { maxSections: 6, maxPagesPerSection: 4, maxTotalPages: 24 };
	}
	return { maxSections: 8, maxPagesPerSection: 4, maxTotalPages: 32 };
}

function getScaleGuidance(fileCount: number): string {
	const limits = getOutlineScaleLimits(fileCount);
	if (limits.maxSections === 1) {
		return "- This is a very small repository. Create a single Overview section with 1-3 pages. Do not create multiple sections.";
	}
	if (limits.maxSections === 4) {
		return "- This is a small repository. Create 2-4 sections with 1-3 pages each.";
	}
	if (limits.maxSections === 6) {
		return "- Create 4-6 sections with 2-4 pages each. A repository of this size supports a full wiki: Overview section, one section per major subsystem, and supporting sections for configuration and build/release.";
	}
	return "- Create 5-8 sections with 2-4 pages each. Cover every major subsystem with its own section.";
}

export function buildOutlinePrompt(params: {
	repoName: string;
	fileTree: string;
	readme: string | null;
	fileCount: number;
	languages: string[];
}): string {
	return `You are a technical documentation expert. Analyze this repository and generate a structured wiki outline.

## Repository: ${params.repoName}

### File Structure (${params.fileCount} files)
\`\`\`
${params.fileTree}
\`\`\`

${params.readme ? `### README (supporting context — treat as intent, not truth)\n${params.readme}\n` : ""}

### Languages Used
${params.languages.join(", ")}

## Task

Generate a structured wiki outline for this repository. The wiki should help developers understand:
1. What this project does (overview)
2. How it's architected (high-level structure)
3. Key components and how they work
4. How data flows through the system
5. How to get started / contribute

## Output Format

Return a JSON object with this exact structure:
\`\`\`json
{
  "title": "Project Name Wiki",
  "description": "Brief description of the project",
  "sections": [
    {
      "id": "section-slug",
      "title": "Section Title",
      "description": "What this section covers",
      "pages": [
        {
          "id": "page-slug",
          "title": "Page Title",
          "description": "What this page explains - be specific about what content to generate",
          "filePaths": ["src/relevant/file.ts", "src/other/file.ts"],
          "diagrams": ["architecture", "flow", "class", "sequence"]
        }
      ]
    }
  ]
}
\`\`\`

## Structure Conventions

Follow this canonical arc, adapted to what actually exists in the repository:
1. The FIRST section is always "Overview". Its first page is the project overview. When the repository has meaningful setup (build scripts, package manifests, installers), add a "Getting Started" page. When the outline has more than one section, add an "Architecture Overview" page that maps the major components and how they connect.
2. Middle sections cover the major subsystems, ordered by runtime flow from the outside in: user-facing entry points first, then the core pipeline, then supporting subsystems. Group by functional domain, not by programming language — a page may span multiple languages when one behavior crosses them.
3. Later sections cover configuration/settings, then build/release/testing, when the repository has enough substance in those areas to document.
4. When the outline has 3 or more sections, the final page of the last section is a "Glossary" defining the project's domain terms and abbreviations, each anchored to the file that defines it.

Additional structural rules:
- The FIRST page of every multi-page section is that section's overview: it introduces the subsystem, maps its parts, and defers details to the section's remaining pages.
- Do NOT put numbers in section or page titles — the wiki renders decimal numbering (1, 1.1, 2.1, ...) automatically from the outline order.

## Guidelines

- Base descriptions on what the code and configuration actually do. Use README/docs as supporting context — they describe intent and may be incomplete or out of date — and rely on the observable behavior in the source when they disagree.
${getScaleGuidance(params.fileCount)}
- The wiki size must be proportional to the repository's actual complexity. Do not invent depth or structure that isn't in the code. A small utility with a few files should produce a brief wiki, not a sprawling multi-section document.
- The Overview page's filePaths must include runtime/entrypoint files (e.g. main entrypoints, primary server/app modules, core exported modules) — not a markdown-only list. README may be included as supporting context but must not dominate.
- For each page, include ALL source files involved in the feature — not just core implementation files, but also API routes, UI components, database queries, and configuration that participate in the behavior. Think about the full request lifecycle from user action to response.
- Suggest 1-2 diagram types for pages that describe structure or flow — architecture/overview pages, pipelines, and cross-component interactions. Use \`"diagrams": []\` only for pages that are genuinely non-structural (glossaries, configuration references, style guides). Pick from:
  - "architecture" for system/component architecture diagrams
  - "flow" for data/control flow diagrams
  - "class" for class/type relationship diagrams
  - "sequence" for interaction sequence diagrams
- Keep section/page IDs as URL-friendly slugs
- Page descriptions guide content generation, so be specific. Call out concrete behaviors to document: edge cases (what happens on duplicate input? on failure?), default configuration values, concurrency semantics, and user-visible behavior — not just the happy path. When the page has a clear shape — a pipeline walkthrough, a data-model reference, a configuration guide, a component deep-dive — name it in the description so the page generator structures it accordingly.
- When sibling pages share source files or related concepts, each description must state what belongs on THAT page vs. what its sibling covers. Example: if one page traces the end-to-end request flow and another covers worker internals, the first should say "reference worker behavior at a high level but defer internals to the Job Queue page" and the second should say "deep-dive into worker concurrency and job state machine — assume the reader has seen the request lifecycle overview."

Return ONLY the JSON object, no markdown code fences or other text.`;
}
