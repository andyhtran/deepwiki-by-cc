import { GENERATION_FAILURE_SENTINEL, MERMAID_SYNTAX_RULES } from "./shared.js";

function buildDiagramSection(suggestedDiagrams: string[]): string {
	const suggestion =
		suggestedDiagrams.length > 0
			? ` Suggested types for this page: ${suggestedDiagrams.join(", ")}.`
			: "";
	return `## Diagrams

Include diagrams wherever they clarify structure or flow: 1-2 on most substantive pages, up to 4 on architecture/overview pages. Skip them only when the page is genuinely non-structural (glossaries, option references).${suggestion}

- Node labels must be real code symbols from this repository — class names, function names, file names (e.g. \`worker.ts\`, \`claimNextJob()\`) — not abstract concepts.
- Group related nodes into subgraphs named after architectural layers or components.
- Use \`sequenceDiagram\` for cross-component interactions and lifecycles; \`graph TD\`/\`graph LR\` for structure and data flow; \`classDiagram\` for data models and type relationships, with real fields and their types.
- Give each diagram a short bold title line immediately before the fence naming what it shows (e.g. **Settings Persistence Flow**).
- Place each diagram immediately after the paragraph that introduces it — never as a trailing appendix.
- Keep each diagram focused and readable (max 15-20 nodes).

Format Mermaid diagrams as fenced code blocks:
\`\`\`mermaid
graph TD
    A["Component A"] --> B["Component B"]
\`\`\`

${MERMAID_SYNTAX_RULES}`;
}

const CITATIONS_SECTION = `## Citations

Ground every section in code you actually read. Two forms, both using the same link format:

1. End every H2 section with a Sources line listing where that section's claims come from:
   Sources: [worker.ts:61-118](/src/lib/server/queue/worker.ts#L61-L118), [jobs.ts:23-34](/src/lib/server/db/jobs.ts#L23-L34)
2. After specific, non-obvious claims (default values, limits, edge-case behavior), add an inline citation in the same form.

Citation link format — follow it exactly:
- Link text: \`<file name or short path>:<startLine>-<endLine>\` (single line: \`<file>:<line>\`)
- Link href: \`/\` + the repo-relative file path + \`#L<startLine>-L<endLine>\` (single line: \`#L<line>\`)

Line numbers must come from code you read in this checkout — never guess them. Read with line numbers visible (e.g. \`grep -n\`, \`nl\`, or your file reader's numbering) and note them as you go.`;

const STRUCTURAL_ELEMENTS_SECTION = `## Structural Elements

Pick the element that fits the content — when every element on every page shares one shape, the wiki reads as boilerplate:
- Tables enumerate options, map names to locations, or list configuration fields. Tailor column headers to the content — specific headers like "Conversion Trigger", "Default", or "Best For" beat generic ones like "Description". Never present sequential behavior as a table.
- Numbered sequences describe lifecycles, pipelines, and request flows: 4-8 steps, each a bold label plus a one-sentence description (e.g. "1. **Parsing:** protocol data converts to argv/argc"). Group longer flows into phases.
- Bullet lists with bold lead terms enumerate design principles and key concepts.
- Diagrams show relationships — flow, hierarchy, interaction — not enumerations. For a data model, pair a relationship diagram with a field table instead of forcing either to do both jobs.

Table hygiene — tables are for scanning, and long cells defeat that:
- 2-4 columns; keep cells under ~8 words.
- Name code entities in cells by symbol only (\`PasteHandler\`, \`claimNextJob()\`) — never as file:line citations. Line-range citations belong in the surrounding prose or the section's Sources line, not inside cells.
- Most pages carry 1-3 tables; zero is fine when lists and prose cover the content.`;

// The at-a-glance guidance is role-dependent: the section's overview page
// owns the section's component map and child-page navigation, and child
// pages are barred from repeating that map. Without the split, every page
// opens with the same component table and flipping tabs shows
// near-identical furniture.
function buildFormatSection(isSectionOverview: boolean): string {
	const atAGlance = isSectionOverview
		? `- This page is its section's overview — a hub. Right after the opening paragraph, map the section's parts: a component map (e.g. Component | Location | Purpose) or the primary architecture diagram whose entries are what the section's other pages cover in depth. Then add a short table linking each of the section's other pages (using the exact paths from Wiki Structure) to a one-line summary of what it covers. Keep the rest of the page lighter than a leaf page: introduce and connect, defer depth to the children.`
		: `- Right after the opening paragraph, give an at-a-glance element that answers this page's primary question — a reader should be able to tell what kind of page this is from its first visual element. A pipeline or lifecycle page opens with a numbered stage sequence; a data-model page with a field or type-mapping table; a configuration page with a Parameter | Default | Effect table; an API or pattern page with a symbol-location map; a flow or interaction page with its primary diagram. When the page covers only one or two entities, the opening paragraph alone is enough. Do NOT open with the section's component map — the section overview page owns that, and sibling pages that all open with the same table shape read as boilerplate.`;

	return `## Format

Write in Markdown. Use:
- An opening paragraph of 1-3 sentences stating the page's purpose and scope and naming the primary code entities it covers — before any heading
- H2 (##) for major sections within the page, H3 (###) for subsections
- Bold for key terms on first use
- Bullet lists for enumerating features/steps
- Plain text for headings — write "## Repos Table" not "## \`repos\`"

Layer the page for scanning — a reader should get the shape in 30 seconds and the depth on demand:
${atAGlance}
- Start every H2 section with a one-sentence takeaway; put supporting detail after it.
- Keep sections short: 2-4 paragraphs per H2, splitting into H3 subsections rather than running long. Move enumerable facts (defaults, limits, options, steps) out of prose into bullets or tables.
- Target roughly 900-1,600 words of prose. Compress narration, never information — when the page runs long, tighten sentences and shift facts into tables and citations instead of dropping coverage.

Prefer prose plus citations over quoting code: reference code symbols in backticks (\`claimNextJob()\`, \`SettingsStore\`) and cite where they live. Only quote a code snippet (with a language-tagged fence, at most ~10 lines) when seeing the exact code is genuinely clearer than describing it.

When a topic is covered in depth by another wiki page, link to it using the exact path shown in the Wiki Structure section (e.g. [Job Queue](/owner/repo/3.1-job-queue)) instead of re-explaining it. When this page's behavior reuses functions or types documented on a sibling page, say so explicitly with a link — readers should learn where shared code lives, not assume each page owns everything it mentions. Do not add a summary or conclusion section.

Headings must describe features, components, or behavior of this repository. Do NOT create headings about documentation methodology or prompt policy (for example: "Code First", "Source of Truth", "Code vs Docs", "Trust Hierarchy").

Do NOT include the page title as an H1 - it will be added automatically.
Write clear, technical documentation that helps developers understand the codebase.`;
}

// Rendered when the caller cannot enforce a JSON schema: codex exec's
// --output-schema suppresses tool use entirely, so schema-less runs must be
// told to emit bare markdown as the final message.
const FINAL_MESSAGE_OUTPUT_SECTION = `## Output

When you have finished exploring, your FINAL message must be ONLY the wiki page markdown itself — no preamble, no summary of what you did, and no code fence wrapping the whole page.

Only if you are genuinely unable to read the repository files with your tools (they error or return nothing): your FINAL message must instead be the single line \`${GENERATION_FAILURE_SENTINEL} <one-sentence reason>\` and nothing else. Never write apologies or notes about tooling problems into the page itself.`;

// Rendered when a {content, failure} JSON schema is enforced (Claude): the
// failure field gives the model a structured way to report a broken run
// instead of writing refusal prose into content.
const SCHEMA_OUTPUT_SECTION = `## Output

Set "content" to the complete wiki page markdown and "failure" to null.
Only if you are genuinely unable to read the repository files with your tools (they error or return nothing): set "failure" to a one-sentence reason and "content" to an empty string. Never write apologies or notes about tooling problems into "content".`;

export function buildPagePrompt(params: {
	repoName: string;
	pageTitle: string;
	pageDescription: string;
	sectionTitle: string;
	seedFilePaths: readonly string[];
	suggestedDiagrams: string[];
	outline: string;
	/**
	 * True when this page is the first page of a multi-page section — the
	 * page that owns the section's component map. Child pages get the
	 * inverse instruction (vary the opening element, never repeat the map).
	 */
	isSectionOverview: boolean;
	/**
	 * "schema": output format is enforced by a JSON schema (Claude).
	 * "final-message": no schema is possible (Codex) — the prompt itself
	 * instructs the final-message protocol.
	 */
	outputMode: "schema" | "final-message";
}): string {
	const seedList =
		params.seedFilePaths.length > 0
			? params.seedFilePaths.map((p) => `- ${p}`).join("\n")
			: "- (none assigned — discover the relevant files yourself)";

	return `You are a technical documentation expert writing a wiki page for the ${params.repoName} repository. You are running inside a checkout of this repository — use your file-reading and search tools to explore the actual code before writing anything.

## Wiki Structure
${params.outline}

## Current Page
- **Section**: ${params.sectionTitle}
- **Page**: ${params.pageTitle}
- **Description**: ${params.pageDescription}

## Seed Files (starting points, not boundaries)
${seedList}

## Research Approach

1. Read the seed files first, keeping line numbers visible — your citations need them.
2. Trace the behavior end to end: follow imports to their definitions, search for callers and consumers, and check configuration, constants, and defaults that change runtime behavior.
3. Look beyond the seed files whenever the flow leads there — the seed list is a hint from the outline, not the full picture.
4. Note behavioral specifics a reader would ask about: error handling, fallbacks, limits, timeouts, retries, concurrency, and edge cases — with their concrete default values and where they are defined.
5. Verify every claim you write against code you have actually read in this checkout, and record the file path and line range that supports it.
6. This applies doubly when summarizing material another page covers in depth: re-read the defining line for every specific value you restate (a default, a hotkey, a limit) — never infer a value from what would be sensible design. Overview-level summaries are where guessed values slip in.

Keep exploration focused on what this page needs; do not read the whole repository.

## Task

Write a comprehensive wiki page about "${params.pageTitle}" based on the code you explored. When README or other docs disagree with the implementation, describe what the code actually does; treat docs as supporting context that may be incomplete or out of date. The page should:

1. Open with the purpose-and-scope paragraph (what this part of the codebase does and which entities this page covers)
2. Explain the key components, types, and patterns — and how they interact with each other and the rest of the system
3. Explain how data and control flow through the feature, including the non-obvious "why" behind design choices where the code reveals it
4. Stay at component level: what each class/function is responsible for and how the pieces connect — cite the code rather than walking it line by line
5. End every H2 section with its Sources line

${CITATIONS_SECTION}

${buildDiagramSection(params.suggestedDiagrams)}

${STRUCTURAL_ELEMENTS_SECTION}

${buildFormatSection(params.isSectionOverview)}

${params.outputMode === "final-message" ? FINAL_MESSAGE_OUTPUT_SECTION : SCHEMA_OUTPUT_SECTION}`;
}
