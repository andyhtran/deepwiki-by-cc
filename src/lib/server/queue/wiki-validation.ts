import type { WikiOutline, WikiPage } from "$lib/types.js";
import { COSMETIC_PAGE_ISSUE_CODES, validateGeneratedPage } from "../ai/page-validation.js";

export type WikiValidationIssueCode =
	| "page_count_mismatch"
	| "missing_page"
	| "unexpected_page"
	| "page_failed"
	| "page_incomplete"
	| "invalid_diagrams_json"
	| "generated_page_invalid";

export interface WikiValidationIssue {
	code: WikiValidationIssueCode;
	message: string;
	pageTitle?: string;
	pageId?: string;
	detail?: string;
}

export interface WikiValidationInput {
	pages: readonly WikiPage[];
	outline?: WikiOutline;
	scopePageDbIds?: ReadonlySet<number>;
}

export function getInvalidCompletedPageErrors(
	issues: readonly WikiValidationIssue[],
): ReadonlyMap<string, string> {
	const errors = new Map<string, string[]>();
	for (const issue of issues) {
		if (
			!issue.pageId ||
			(issue.code !== "invalid_diagrams_json" && issue.code !== "generated_page_invalid")
		) {
			continue;
		}
		const detail = issue.detail ? `${issue.message} (${issue.detail})` : issue.message;
		const pageErrors = errors.get(issue.pageId) ?? [];
		pageErrors.push(detail);
		errors.set(issue.pageId, pageErrors);
	}
	return new Map(
		[...errors].map(([pageId, pageErrors]) => [
			pageId,
			`Stored page validation failed: ${pageErrors.join("; ").slice(0, 900)}`,
		]),
	);
}

function outlinePageIds(outline: WikiOutline): Set<string> {
	return new Set(outline.sections.flatMap((section) => section.pages.map((page) => page.id)));
}

function parseDiagrams(
	raw: string | null,
	page: WikiPage,
): {
	diagrams: string[];
	issues: WikiValidationIssue[];
} {
	if (!raw) return { diagrams: [], issues: [] };
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
			return { diagrams: parsed, issues: [] };
		}
	} catch {}
	return {
		diagrams: [],
		issues: [
			{
				code: "invalid_diagrams_json",
				message: "Page diagrams are not a JSON string array",
				pageTitle: page.title,
				pageId: page.page_id,
			},
		],
	};
}

export function validateWikiPages(input: WikiValidationInput): WikiValidationIssue[] {
	const issues: WikiValidationIssue[] = [];
	const pageByOutlineId = new Map(input.pages.map((page) => [page.page_id, page]));

	if (input.outline && !input.scopePageDbIds) {
		const expectedIds = outlinePageIds(input.outline);
		if (input.pages.length !== expectedIds.size) {
			issues.push({
				code: "page_count_mismatch",
				message: `Expected ${expectedIds.size} pages but found ${input.pages.length}`,
			});
		}
		for (const pageId of expectedIds) {
			if (!pageByOutlineId.has(pageId)) {
				issues.push({ code: "missing_page", message: "Outline page is missing", pageId });
			}
		}
		for (const page of input.pages) {
			if (!expectedIds.has(page.page_id)) {
				issues.push({
					code: "unexpected_page",
					message: "Wiki contains a page that is not in the outline",
					pageTitle: page.title,
					pageId: page.page_id,
				});
			}
		}
	}

	const scopedPages = input.scopePageDbIds
		? input.pages.filter((page) => input.scopePageDbIds?.has(page.id))
		: input.pages;

	if (input.scopePageDbIds) {
		const foundDbIds = new Set(scopedPages.map((page) => page.id));
		for (const pageDbId of input.scopePageDbIds) {
			if (foundDbIds.has(pageDbId)) continue;
			issues.push({
				code: "missing_page",
				message: "Scoped wiki page is missing",
				pageId: String(pageDbId),
			});
		}
	}

	for (const page of scopedPages) {
		if (page.status === "failed") {
			issues.push({
				code: "page_failed",
				message: page.error_message ?? "Page generation failed",
				pageTitle: page.title,
				pageId: page.page_id,
			});
			continue;
		}
		if (page.status !== "completed") {
			issues.push({
				code: "page_incomplete",
				message: `Page status is ${page.status}`,
				pageTitle: page.title,
				pageId: page.page_id,
			});
			continue;
		}

		const { diagrams, issues: diagramIssues } = parseDiagrams(page.diagrams, page);
		issues.push(...diagramIssues);

		const pageIssues = validateGeneratedPage({
			title: page.title,
			content: page.content,
			diagrams,
		});
		for (const issue of pageIssues) {
			// Cosmetic issues only fail fresh output (where a retry is cheap);
			// failing a stored page over them would contradict the backfill's
			// policy and let a sync retroactively fail untouched legacy pages.
			if (COSMETIC_PAGE_ISSUE_CODES.has(issue.code)) continue;
			issues.push({
				code: "generated_page_invalid",
				message: issue.message,
				pageTitle: page.title,
				pageId: page.page_id,
				detail: issue.detail ?? issue.code,
			});
		}
	}

	return issues;
}

export function formatWikiValidationIssues(
	issues: readonly WikiValidationIssue[],
	totalPages: number,
	action: string,
): string {
	const failedPages = issues.filter((issue) => issue.code === "page_failed");
	if (failedPages.length > 0) {
		const sample = failedPages
			.slice(0, 3)
			.map((issue) => issue.pageTitle ?? issue.pageId)
			.filter((title): title is string => Boolean(title))
			.join(", ");
		return `${failedPages.length}/${totalPages} pages failed during ${action}${sample ? `: ${sample}` : ""}`;
	}

	const sample = issues
		.slice(0, 3)
		.map((issue) => {
			const target = issue.pageTitle ?? issue.pageId;
			const detail = issue.detail ? ` (${issue.detail})` : "";
			return target ? `${target}: ${issue.message}${detail}` : `${issue.message}${detail}`;
		})
		.join("; ");
	return `Wiki validation failed after ${action}${sample ? `: ${sample}` : ""}`;
}
