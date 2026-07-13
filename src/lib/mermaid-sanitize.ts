const QUOTED_SHAPE_LABEL_RE = /(^|[^\w"])([A-Za-z][\w-]*)([[{(])\s*"([^"\n]*)"\s*([\]})])/g;

// Single <word> tokens are placeholder syntax the prompts forbid (e.g.
// output/<kind>/). Paired HTML elements and void line-break elements are
// preserved because Mermaid can render them inside HTML labels.
const ANGLE_TOKEN_RE = /(?<!<)<([A-Za-z][A-Za-z0-9_-]*)>(?!>)/gi;
const VOID_HTML_TAGS: ReadonlySet<string> = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

function isHtmlElement(source: string, matchIndex: number, token: string, tag: string): boolean {
	const normalizedTag = tag.toLowerCase();
	if (VOID_HTML_TAGS.has(normalizedTag)) return true;
	const remainder = source.slice(matchIndex + token.length);
	return new RegExp(`</${normalizedTag}\\s*>`, "i").test(remainder);
}

function rewriteAnglePlaceholders(source: string, replacement: (tag: string) => string): string {
	return source.replace(ANGLE_TOKEN_RE, (token, tag: string, offset: number) => {
		if (isHtmlElement(source, offset, token, tag)) return token;
		return replacement(tag);
	});
}

/** True when the code still contains placeholder tokens sanitizeMermaid would rewrite. */
export function containsAnglePlaceholder(code: string): boolean {
	ANGLE_TOKEN_RE.lastIndex = 0;
	for (const match of code.matchAll(ANGLE_TOKEN_RE)) {
		if (!isHtmlElement(code, match.index ?? 0, match[0], match[1])) return true;
	}
	return false;
}

function matchingShapeDelimiter(open: string, close: string): boolean {
	return (
		(open === "[" && close === "]") ||
		(open === "{" && close === "}") ||
		(open === "(" && close === ")")
	);
}

export function sanitizeMermaid(src: string): string {
	// classDiagram gets ~T~ (mermaid's generics syntax) because braces collide
	// with class-body delimiters there; {T} reads naturally everywhere else.
	const firstLine =
		src
			.split("\n")
			.find((line) => line.trim())
			?.trim()
			.toLowerCase() ?? "";
	const isClassDiagram = firstLine.startsWith("classdiagram");
	const normalized = rewriteAnglePlaceholders(src.replace(/->>>+/g, "->>"), (tag) =>
		isClassDiagram ? `~${tag}~` : `{${tag}}`,
	).replace(
		QUOTED_SHAPE_LABEL_RE,
		(match, prefix: string, id: string, open: string, label: string, close: string) => {
			if (!matchingShapeDelimiter(open, close)) return match;
			return `${prefix}${id}${open}"${label}"${close}`;
		},
	);

	return normalized.replace(/(\w+)\[([^\]"]+)\]/g, (_match, id: string, label: string) => {
		if (/[():,;{}|<>]/.test(label)) {
			return `${id}["${label.replace(/"/g, "#quot;")}"]`;
		}
		return _match;
	});
}
