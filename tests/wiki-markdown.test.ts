import { describe, expect, test } from "bun:test";
import { marked } from "marked";
import { createWikiRenderer, type WikiRendererOptions } from "$lib/wiki-markdown.js";

const BASE = "https://github.com/acme/widget/blob/abc123/";

async function render(markdown: string, options: WikiRendererOptions = {}): Promise<string> {
	const { renderer } = createWikiRenderer(options);
	return marked.parse(markdown, { renderer });
}

describe("citation pills", () => {
	test("line-range citation text renders as a pill anchor", async () => {
		const html = await render(`See [worker.ts:61-118](${BASE}src/worker.ts#L61-L118).`);
		expect(html).toContain(
			`<a class="citation" href="${BASE}src/worker.ts#L61-L118" target="_blank" rel="noopener noreferrer">worker.ts:61-118</a>`,
		);
	});

	test("single-line citation text renders as a pill anchor", async () => {
		const html = await render(`See [jobs.ts:23](${BASE}src/jobs.ts#L23).`);
		expect(html).toContain('class="citation"');
		expect(html).toContain(">jobs.ts:23</a>");
	});

	test("ordinary links are untouched", async () => {
		const html = await render("See the [Job Queue](/acme/widget/3.1-job-queue) page.");
		expect(html).not.toContain("citation");
		expect(html).toContain('<a href="/acme/widget/3.1-job-queue">Job Queue</a>');
	});

	test("prose text with a colon does not become a pill", async () => {
		const html = await render(`[Note: important](${BASE}README.md)`);
		expect(html).not.toContain("citation");
	});
});

describe("absolute-path link fallback", () => {
	const options: WikiRendererOptions = {
		pageFilePaths: ["src/worker.ts"],
		sourceBaseUrl: BASE,
	};

	test("resolves declared repo files to the source base URL", async () => {
		const html = await render("[the worker](/home/checkout/src/worker.ts)", options);
		expect(html).toContain(`<a href="${BASE}src/worker.ts">the worker</a>`);
	});

	test("preserves #L fragments when resolving citations", async () => {
		const html = await render("[worker.ts:10-20](/src/worker.ts#L10-L20)", options);
		expect(html).toContain(`href="${BASE}src/worker.ts#L10-L20"`);
		expect(html).toContain('class="citation"');
	});

	test("falls back to inline code without a source base URL", async () => {
		const html = await render("[the worker](/src/worker.ts)", { pageFilePaths: ["src/worker.ts"] });
		expect(html).toContain("<code>src/worker.ts</code>");
		expect(html).not.toContain("<a ");
	});

	test("leaves absolute paths that match no declared file alone", async () => {
		const html = await render("[mystery](/src/unknown.ts)", options);
		expect(html).toContain('<a href="/src/unknown.ts">mystery</a>');
	});

	test("repo-path images render as inline code", async () => {
		const html = await render("![diagram](/src/worker.ts)", options);
		expect(html).toContain("<code>src/worker.ts</code>");
		expect(html).not.toContain("<img");
	});
});

describe("sources lines", () => {
	test("paragraphs starting with Sources: get the sources-line class", async () => {
		const html = await render(`Sources: [worker.ts:61-118](${BASE}src/worker.ts#L61-L118)`);
		expect(html).toContain('<p class="sources-line">Sources: ');
	});

	test("singular Source: lines from older wikis get the class too", async () => {
		const html = await render("Source: `src/worker.ts`");
		expect(html).toContain('<p class="sources-line">Source: ');
	});

	test("ordinary paragraphs are untouched", async () => {
		const html = await render("This mentions Sources: in the middle.\n\nAnother paragraph.");
		expect(html).not.toContain("sources-line");
	});
});

describe("headings", () => {
	test("assigns slug IDs and collects H2/H3 only", async () => {
		const { renderer, headings } = createWikiRenderer();
		const html = await marked.parse("## Job Queue\n\n### Retry Policy\n\n#### Deep Dive", {
			renderer,
		});
		expect(html).toContain('<h2 id="job-queue">');
		expect(html).toContain('<h3 id="retry-policy">');
		expect(headings).toEqual([
			{ id: "job-queue", text: "Job Queue", level: 2 },
			{ id: "retry-policy", text: "Retry Policy", level: 3 },
		]);
	});

	test("deduplicates repeated heading IDs across segments", async () => {
		const { renderer } = createWikiRenderer();
		const first = await marked.parse("## Setup", { renderer });
		const second = await marked.parse("## Setup", { renderer });
		expect(first).toContain('id="setup"');
		expect(second).toContain('id="setup-1"');
	});
});

describe("code blocks", () => {
	test("highlights fenced code with a known language", async () => {
		const html = await render("```ts\nconst x: number = 1;\n```");
		expect(html).toContain('class="hljs language-ts"');
	});
});
