import { findTopLevelMermaidFences } from "$lib/markdown-fences.js";
import { containsAnglePlaceholder, sanitizeMermaid } from "$lib/mermaid-sanitize.js";
import { GENERATION_FAILURE_SENTINEL } from "../prompts/shared.js";
import { isValidMermaidSyntax } from "./diagram-policy.js";

/**
 * Raised when the agent itself reports it could not do the work — via the
 * schema "failure" field or the final-message sentinel. A deterministic
 * signal, unlike the prose regexes below, which only exist as a fallback for
 * models that ignore the failure protocol and for legacy stored content.
 */
export class AgentReportedFailureError extends Error {
	constructor(label: string, reason: string) {
		super(`Agentic ${label} reported failure: ${reason}`);
		this.name = "AgentReportedFailureError";
	}
}

/** Returns the reason from a sentinel-only final message, or null. */
export function extractReportedFailure(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith(GENERATION_FAILURE_SENTINEL)) return null;
	return trimmed.slice(GENERATION_FAILURE_SENTINEL.length).trim() || "no reason given";
}

const AGENTIC_INFRA_FAILURE_PATTERNS: readonly RegExp[] = [
	/bwrap:\s*No permissions to create a new namespace/i,
	/execution environment blocks all filesystem commands/i,
	/(?:shell|command) (?:runner|wrapper|tool|commands?).{0,80}(?:fail|blocked|cannot|can't|could not).{0,80}(?:before execution|before executing|before they run)/is,
	// Anchored to session/sandbox wording so docs that describe normal read
	// failures ("files that cannot be read are skipped... Environment ...")
	// don't trip it — a bare "environment" tail overmatched real pages.
	/(?:repository|repo|checkout|source) (?:files?|source|checkout)?.{0,80}(?:not readable|could not be read|cannot be read|blocked).{0,80}(?:available tools|current session|this session|this environment|execution environment|sandbox(?:ed)? environment)/is,
	/(?:can't|cannot|could not).{0,80}(?:write|produce|complete).{0,80}(?:wiki page|requested page).{0,120}(?:checkout|repository|repo|source files).{0,80}(?:not readable|blocked|could not be read|cannot be read)/is,
	/MCP repository resources.*none are available/is,
];

const AGENTIC_REFUSAL_PATTERNS: readonly RegExp[] = [
	/\b(?:I|we) (?:can't|cannot|could not|am unable to|are unable to) (?:access|inspect|read|analyze) (?:the )?(?:repository|repo|source files|checkout)\b/i,
	/\b(?:I|we) (?:don't|do not) have access to (?:the )?(?:repository|repo|source files|checkout|filesystem)\b/i,
	/\bno repository files were provided\b/i,
];

export type GeneratedPageIssueCode =
	| "empty_content"
	| "agentic_infra_failure"
	| "agentic_refusal"
	| "invalid_mermaid"
	| "unsanitized_mermaid_placeholder"
	| "unresolved_source_file";

/**
 * Issue codes that make a page ugly, not unusable: display-time
 * sanitization already repairs or downgrades bad mermaid blocks. Fresh
 * generation still hard-fails on them (a retry is cheap at that point), but
 * stored pages must not be retroactively failed over them — the validation
 * backfill deliberately spares them, and post-sync wiki validation has to
 * agree or a sync would flip untouched legacy pages to failed.
 */
export const COSMETIC_PAGE_ISSUE_CODES: ReadonlySet<GeneratedPageIssueCode> = new Set([
	"invalid_mermaid",
	"unsanitized_mermaid_placeholder",
]);

export interface GeneratedPageIssue {
	code: GeneratedPageIssueCode;
	message: string;
	detail?: string;
}

export interface GeneratedPageValidationInput {
	title: string;
	content: string | null | undefined;
	diagrams?: readonly string[] | null;
	repoFiles?: readonly string[] | null;
	sourceFilePaths?: readonly string[] | null;
}

// Non-prose matches are failures only when the surrounding prose describes an
// inability to produce the page, or the page contains no narrative beyond the
// error dump. This keeps short troubleshooting examples from becoming state.
const NON_PROSE_FAILURE_CONTEXT_RE =
	/\b(?:i|we|this page|the page|requested page)\b.{0,100}\b(?:can't|cannot|could not|am unable to|are unable to|failed)\b|\b(?:unable|failed)\s+to\s+(?:access|inspect|read|analyze|write|produce|complete)\s+(?:this|the|requested)\s+(?:wiki\s+)?page\b/is;

// Drop fenced code blocks, inline code spans, and blockquote lines so matching
// sees only the prose a reader would treat as the page's own claims.
function proseOnly(content: string): string {
	const out: string[] = [];
	let openFence: { char: "`" | "~"; length: number } | null = null;
	for (const line of content.split("\n")) {
		const fence = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
		if (openFence) {
			if (fence) {
				const marker = fence[1];
				if (
					marker[0] === openFence.char &&
					marker.length >= openFence.length &&
					fence[2].trim() === ""
				) {
					openFence = null;
				}
			}
			continue;
		}
		if (fence) {
			openFence = {
				char: fence[1][0] as "`" | "~",
				length: fence[1].length,
			};
			continue;
		}
		if (/^\s{0,3}>/.test(line)) continue;
		out.push(line.replace(/`[^`\n]*`/g, " "));
	}
	return out.join("\n");
}

function matchFailureSignal(content: string, patterns: readonly RegExp[]): string | null {
	if (!patterns.some((pattern) => pattern.test(content))) return null;
	const prose = proseOnly(content);
	const inProse = patterns.some((pattern) => pattern.test(prose));
	const narrative = prose.replace(/^\s{0,3}#{1,6}\s+.*$/gm, "").trim();
	if (!inProse && narrative && !NON_PROSE_FAILURE_CONTEXT_RE.test(prose)) {
		return null;
	}
	return content.replace(/\s+/g, " ").trim().slice(0, 220);
}

export function detectAgenticInfrastructureFailure(content: string): string | null {
	return matchFailureSignal(content, AGENTIC_INFRA_FAILURE_PATTERNS);
}

export function assertNoAgenticInfrastructureFailure(content: string, label: string): void {
	const preview = detectAgenticInfrastructureFailure(content);
	if (preview) {
		throw new Error(`Agentic ${label} failed to inspect repository: ${preview}`);
	}
}

export function detectAgenticRefusal(content: string): string | null {
	return matchFailureSignal(content, AGENTIC_REFUSAL_PATTERNS);
}

function validateMermaidCode(code: string, issues: GeneratedPageIssue[]): void {
	const sanitized = sanitizeMermaid(code);
	if (containsAnglePlaceholder(code)) {
		issues.push({
			code: "unsanitized_mermaid_placeholder",
			message: "Mermaid contains angle-bracket placeholders",
			detail: code.split("\n")[0]?.trim(),
		});
	}
	if (!isValidMermaidSyntax(sanitized)) {
		issues.push({
			code: "invalid_mermaid",
			message: "Mermaid block has an unsupported diagram type",
			detail: sanitized.split("\n")[0]?.trim(),
		});
	}
}

export function validateGeneratedPage(input: GeneratedPageValidationInput): GeneratedPageIssue[] {
	const issues: GeneratedPageIssue[] = [];
	const content = input.content ?? "";
	const trimmed = content.trim();

	if (!trimmed) {
		issues.push({ code: "empty_content", message: "Generated page content is empty" });
		return issues;
	}

	const infraPreview = detectAgenticInfrastructureFailure(content);
	if (infraPreview) {
		issues.push({
			code: "agentic_infra_failure",
			message: "Generated page reports that repository inspection failed",
			detail: infraPreview,
		});
	}

	const refusalPreview = detectAgenticRefusal(content);
	if (refusalPreview) {
		issues.push({
			code: "agentic_refusal",
			message: "Generated page contains generic access/refusal prose",
			detail: refusalPreview,
		});
	}

	for (const block of findTopLevelMermaidFences(content)) {
		validateMermaidCode(block.code, issues);
	}
	for (const diagram of input.diagrams ?? []) {
		validateMermaidCode(diagram, issues);
	}

	if (input.repoFiles && input.sourceFilePaths) {
		const repoFileSet = new Set(input.repoFiles);
		for (const filePath of input.sourceFilePaths) {
			if (repoFileSet.has(filePath)) continue;
			issues.push({
				code: "unresolved_source_file",
				message: "Page references a source file that is not in the repository scan",
				detail: filePath,
			});
		}
	}

	return issues;
}

export class GeneratedPageValidationError extends Error {
	constructor(
		readonly title: string,
		readonly issues: readonly GeneratedPageIssue[],
	) {
		super(
			`Generated page "${title}" failed validation: ${issues
				.map((issue) => issue.detail ?? issue.message)
				.slice(0, 3)
				.join("; ")}`,
		);
		this.name = "GeneratedPageValidationError";
	}
}

export function assertGeneratedPageValid(input: GeneratedPageValidationInput): void {
	const issues = validateGeneratedPage(input);
	if (issues.length > 0) {
		throw new GeneratedPageValidationError(input.title, issues);
	}
}
