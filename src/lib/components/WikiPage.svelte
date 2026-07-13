<script lang="ts">
import { splitOnMermaidFences } from "$lib/markdown-fences.js";
import type { PageHeading } from "$lib/wiki-markdown.js";
import MermaidDiagram from "./MermaidDiagram.svelte";

export type { PageHeading };

type Segment = { type: "html"; value: string } | { type: "mermaid"; code: string };

let {
	page,
	sourceBaseUrl,
	sourceFilesPosition = "bottom",
	onHeadings,
}: {
	page: any;
	sourceBaseUrl?: string;
	sourceFilesPosition?: "top" | "bottom";
	onHeadings?: (headings: PageHeading[]) => void;
} = $props();
let segments: Segment[] = $state([]);

$effect(() => {
	if (!page?.content) {
		segments = [];
		onHeadings?.([]);
		return;
	}

	renderMarkdown(page.content);
});

async function renderMarkdown(markdown: string) {
	const { marked } = await import("marked");
	const DOMPurify = (await import("dompurify")).default;
	const { createWikiRenderer } = await import("$lib/wiki-markdown.js");

	// One renderer across all segments so heading IDs remain globally unique.
	const { renderer, headings } = createWikiRenderer({
		pageFilePaths: Array.isArray(page?.file_paths) ? (page.file_paths as string[]) : [],
		sourceBaseUrl,
	});

	const chunks = splitOnMermaidFences(markdown);
	const nextSegments: Segment[] = [];

	for (const chunk of chunks) {
		if (chunk.type === "mermaid") {
			nextSegments.push({ type: "mermaid", code: chunk.code });
			continue;
		}
		if (!chunk.value.trim()) continue;
		const raw = await marked.parse(chunk.value, { renderer });
		const sanitized = DOMPurify.sanitize(raw, {
			ADD_TAGS: ["div"],
			ADD_ATTR: ["class", "id"],
		});
		nextSegments.push({ type: "html", value: sanitized });
	}

	segments = nextSegments;
	onHeadings?.(headings);
}

function formatMs(ms: number | null): string {
	if (!ms) return "";
	if (ms < 1000) return `${ms}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.round(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}
</script>

{#snippet relevantFiles(position: "top" | "bottom")}
	{#if page.file_paths?.length > 0}
		<details class="relevant-files" class:at-top={position === 'top'}>
			<summary>Relevant source files ({page.file_paths.length})</summary>
			<ul>
				{#each page.file_paths as path}
					<li>
						{#if sourceBaseUrl}
							<a href="{sourceBaseUrl}{path}" target="_blank" rel="noopener noreferrer"><code>{path}</code></a>
						{:else}
							<code>{path}</code>
						{/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}
{/snippet}

{#if page}
	<article class="wiki-page">
		<h1>{page.title}</h1>
		{#if page.status === 'generating'}
			<div class="generating-badge">Generating...</div>
		{:else if page.status === 'failed'}
			<div class="error-badge">Generation failed: {page.error_message || 'Unknown error'}</div>
		{/if}

		{#if sourceFilesPosition === 'top'}
			{@render relevantFiles('top')}
		{/if}

		<div class="content">
			{#each segments as segment}
				{#if segment.type === 'html'}
					{@html segment.value}
				{:else}
					{#key segment.code}
						<MermaidDiagram code={segment.code} />
					{/key}
				{/if}
			{/each}
		</div>

		{#if sourceFilesPosition === 'bottom'}
			{@render relevantFiles('bottom')}
		{/if}

		{#if page.model || page.generation_time_ms || page.prompt_tokens}
			<div class="page-stats">
				{#if page.model}
					<span class="page-stat">{page.model}</span>
				{/if}
				{#if page.generation_time_ms}
					<span class="page-stat">{formatMs(page.generation_time_ms)}</span>
				{/if}
				{#if page.prompt_tokens || page.completion_tokens}
					<span class="page-stat">
						{(page.prompt_tokens || 0) + (page.completion_tokens || 0)} tokens
					</span>
				{/if}
			</div>
		{/if}
	</article>
{:else}
	<div class="empty-state">
		<p>Select a page from the sidebar to view its content.</p>
	</div>
{/if}

<style>
	.wiki-page {
		max-width: 900px;
	}

	h1 {
		font-size: 2rem;
		color: var(--color-fg-emphasis);
		margin-bottom: 1rem;
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--color-border-muted);
	}

	.generating-badge {
		display: inline-block;
		padding: 0.25rem 0.75rem;
		background: var(--color-accent-subtle);
		color: var(--color-accent-fg);
		border-radius: 20px;
		font-size: 0.8rem;
		margin-bottom: 1rem;
	}

	.error-badge {
		display: inline-block;
		padding: 0.25rem 0.75rem;
		background: var(--color-danger-subtle);
		color: var(--color-danger-fg);
		border-radius: 20px;
		font-size: 0.8rem;
		margin-bottom: 1rem;
	}

	.content {
		color: var(--color-fg-default);
	}

	.content :global(h2) {
		font-size: 1.5rem;
		color: var(--color-fg-emphasis);
		margin: 2rem 0 1rem;
		padding-bottom: 0.375rem;
		border-bottom: 1px solid var(--color-border-muted);
	}

	.content :global(h3) {
		font-size: 1.25rem;
		color: var(--color-fg-emphasis);
		margin: 1.5rem 0 0.75rem;
	}

	.content :global(p) {
		margin-bottom: 1rem;
	}

	/* Line-range citations render as compact mono badges so grounding scans
	   as metadata instead of interrupting the prose. */
	.content :global(a.citation) {
		display: inline-block;
		font-family: 'SF Mono', SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace;
		font-size: 0.72rem;
		line-height: 1.5;
		padding: 0 0.5em;
		background: var(--color-bg-subtle);
		/* border-muted matches the pill's own background in dark mode, making
		   the outline invisible — border-default stays hairline in both themes. */
		border: 1px solid var(--color-border-default);
		border-radius: 2em;
		color: var(--color-accent-fg);
		text-decoration: none;
		white-space: nowrap;
		vertical-align: 0.1em;
	}

	.content :global(a.citation:hover) {
		border-color: var(--color-accent-fg);
	}

	.content :global(p.sources-line) {
		font-size: 0.8rem;
		color: var(--color-fg-muted);
	}

	.content :global(pre) {
		background: var(--color-bg-subtle);
		border: 1px solid var(--color-border-default);
		border-radius: 6px;
		padding: 1rem;
		overflow-x: auto;
		margin-bottom: 1rem;
		font-size: 0.85rem;
		line-height: 1.5;
	}

	.content :global(code) {
		font-family: 'SF Mono', SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace;
		font-size: 0.85em;
	}

	.content :global(:not(pre) > code) {
		background: var(--color-bg-subtle);
		padding: 0.2em 0.4em;
		border-radius: 3px;
		font-size: 0.85em;
	}

	.content :global(ul), .content :global(ol) {
		margin-bottom: 1rem;
		padding-left: 2rem;
	}

	.content :global(li) {
		margin-bottom: 0.25rem;
	}

	.content :global(blockquote) {
		border-left: 3px solid var(--color-border-default);
		padding-left: 1rem;
		color: var(--color-fg-muted);
		margin-bottom: 1rem;
	}

	.content :global(strong) {
		color: var(--color-fg-emphasis);
	}

	/* Content-width with hairline row dividers only: a full border grid at
	   100% width makes every table read as heavy boilerplate regardless of
	   its content. */
	.content :global(table) {
		width: auto;
		max-width: 100%;
		border-collapse: collapse;
		margin-bottom: 1rem;
		font-size: 0.9rem;
	}

	.content :global(th),
	.content :global(td) {
		padding: 0.4rem 1.25rem 0.4rem 0.5rem;
		border: 0;
		border-bottom: 1px solid var(--color-border-muted);
		text-align: left;
		vertical-align: top;
	}

	.content :global(th) {
		background: var(--color-bg-subtle);
		border-bottom-color: var(--color-border-default);
		font-weight: 600;
		color: var(--color-fg-emphasis);
	}

	/* A cell that is a single code span is a symbol or filename — never let
	   it break mid-name. */
	.content :global(td > code:only-child) {
		white-space: nowrap;
	}

	.relevant-files {
		margin: 2rem 0 0;
		padding: 0.5rem 0.75rem;
		background: var(--color-bg-subtle);
		border: 1px solid var(--color-border-muted);
		border-radius: 6px;
	}

	.relevant-files.at-top {
		margin: 0 0 1.5rem;
	}

	.relevant-files summary {
		cursor: pointer;
		font-size: 0.85rem;
		color: var(--color-fg-muted);
		user-select: none;
	}

	.relevant-files ul {
		list-style: none;
		padding: 0.5rem 0 0.25rem;
		margin: 0;
	}

	.relevant-files li {
		margin-bottom: 0.25rem;
	}

	.relevant-files code {
		font-size: 0.8rem;
		color: var(--color-accent-fg);
	}

	.relevant-files a {
		text-decoration: none;
	}

	.relevant-files a:hover code {
		text-decoration: underline;
	}

	.page-stats {
		margin-top: 1.5rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-border-muted);
		display: flex;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.page-stat {
		font-size: 0.7rem;
		color: var(--color-fg-subtle);
		background: var(--color-bg-default);
		padding: 0.15rem 0.5rem;
		border-radius: 4px;
		border: 1px solid var(--color-border-muted);
	}

	.empty-state {
		display: flex;
		align-items: center;
		justify-content: center;
		height: 300px;
		color: var(--color-fg-subtle);
	}

	/* On narrow screens, switch tables to block-level so wide tables can
	   scroll horizontally inside the article instead of stretching the page
	   layout. Desktop rendering (display: table, content width) is unchanged. */
	@media (max-width: 767px) {
		.content :global(table) {
			display: block;
			overflow-x: auto;
		}
	}
</style>
