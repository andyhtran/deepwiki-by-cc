import hljs from "highlight.js";
import { Renderer, type Tokens } from "marked";
import { findRepoFileSuffix } from "./repo-files.js";

// Statically imports marked + highlight.js, so load this module with a
// dynamic import from components to keep both out of the initial bundle.

export interface PageHeading {
	id: string;
	text: string;
	level: number;
}

export interface WikiRendererOptions {
	/** Repo-relative source files this page declares; used to resolve absolute-path links. */
	pageFilePaths?: readonly string[];
	/** GitHub blob base URL ending in "/", e.g. https://github.com/o/r/blob/main/ */
	sourceBaseUrl?: string;
}

function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// Link text shaped like `worker.ts:61-118` (or `worker.ts:61`) is a
// line-range citation; render it as a compact pill instead of a prose link.
const CITATION_TEXT = /^[\w./-]+:\d+(?:-\d+)?$/;

/**
 * Builds the marked renderer for wiki page content. The returned `headings`
 * array fills in as content is parsed; reuse one renderer across all of a
 * page's markdown segments so heading IDs stay globally unique.
 */
export function createWikiRenderer(options: WikiRendererOptions = {}): {
	renderer: Renderer;
	headings: PageHeading[];
} {
	const { sourceBaseUrl } = options;
	const pageFileSet = new Set<string>(options.pageFilePaths ?? []);
	const headings: PageHeading[] = [];
	const idCounts: Record<string, number> = {};

	const renderer = new Renderer();

	renderer.code = ({ text, lang }: { text: string; lang?: string }) => {
		if (lang && hljs.getLanguage(lang)) {
			const highlighted = hljs.highlight(text, { language: lang }).value;
			return `<pre><code class="hljs language-${lang}">${highlighted}</code></pre>`;
		}
		const auto = hljs.highlightAuto(text).value;
		return `<pre><code class="hljs">${auto}</code></pre>`;
	};

	// Bind-before-override captures `this === renderer` so the original
	// implementation's call to `this.parser.parseInline(tokens)` resolves the
	// parser that marked attaches to the renderer at parse time.
	const originalLink = renderer.link.bind(renderer);
	const originalImage = renderer.image.bind(renderer);
	const originalParagraph = renderer.paragraph.bind(renderer);

	renderer.link = (token: Tokens.Link) => {
		const href = token.href ?? "";
		// Absolute-path citations carry their #L10-L42 fragment on the href;
		// strip it before suffix matching and re-attach to the resolved URL
		// (GitHub uses the same anchor form).
		const hashIndex = href.indexOf("#");
		const path = hashIndex === -1 ? href : href.slice(0, hashIndex);
		const fragment = hashIndex === -1 ? "" : href.slice(hashIndex);
		const suffix = findRepoFileSuffix(path, pageFileSet);
		if (suffix && !sourceBaseUrl) {
			// No GitHub base URL available — drop the link and render the repo
			// path as inline code so the reader still sees which file was meant.
			return `<code>${escapeHtml(suffix)}</code>`;
		}
		const resolvedHref = suffix ? `${sourceBaseUrl}${suffix}${fragment}` : href;
		if (CITATION_TEXT.test(token.text)) {
			return `<a class="citation" href="${escapeHtml(resolvedHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(token.text)}</a>`;
		}
		return suffix ? originalLink({ ...token, href: resolvedHref }) : originalLink(token);
	};

	renderer.image = (token: Tokens.Image) => {
		const href = token.href ?? "";
		const suffix = findRepoFileSuffix(href, pageFileSet);
		if (!suffix) return originalImage(token);
		// GitHub blob URLs don't serve raw image content, so fall back to
		// inline code regardless of whether sourceBaseUrl is set.
		return `<code>${escapeHtml(suffix)}</code>`;
	};

	// Sources lines are grounding metadata, not prose — tag them so CSS can
	// render them as a muted footer to their section. Older wikis emit the
	// singular "Source:" form, so accept both.
	renderer.paragraph = (token: Tokens.Paragraph) => {
		const html = originalParagraph(token);
		if (!/^Sources?:\s/.test(token.text ?? "")) return html;
		return html.replace(/^<p>/, '<p class="sources-line">');
	};

	renderer.heading = ({ text, depth }: { text: string; depth: number }) => {
		const plainText = text.replace(/<[^>]+>/g, "");
		let id = plainText
			.toLowerCase()
			.replace(/[^\w]+/g, "-")
			.replace(/^-|-$/g, "");

		if (idCounts[id] !== undefined) {
			idCounts[id]++;
			id = `${id}-${idCounts[id]}`;
		} else {
			idCounts[id] = 0;
		}

		if (depth === 2 || depth === 3) {
			headings.push({ id, text: plainText, level: depth });
		}

		return `<h${depth} id="${id}">${text}</h${depth}>`;
	};

	return { renderer, headings };
}
