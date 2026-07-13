import { findRepoFileSuffix } from "../../repo-files.js";

// Post-processing for generated wiki markdown. Models occasionally emit file
// references as absolute filesystem paths (e.g. an inherited container working
// directory prepended to a real repo-relative path) instead of plain
// repo-relative paths. We rewrite any such link whose tail matches a known
// repo file into a GitHub blob URL (or inline code when no URL is available).

// Matches markdown links and images whose href starts with a single `/` (not
// `//`, which would be a protocol-relative URL). Capture groups:
//   1: "!" for images, empty string otherwise
//   2: link text / alt text
//   3: the full href starting with "/"
const ABSOLUTE_PATH_LINK_RE = /(!?)\[([^\]]*)\]\((\/(?!\/)[^)\s]+)\)/g;

export interface LinkPolicyContext {
	repoUrl?: string | null;
	defaultBranch?: string | null;
	/**
	 * Commit the wiki content was generated from. When set, file links pin to
	 * it instead of the branch, so line-range citations stay accurate as the
	 * branch moves.
	 */
	commitSha?: string | null;
	// Full list of repo-relative file paths. Used to identify which suffix of
	// an absolute-path link is the real file reference.
	repoFiles?: readonly string[];
}

// GitHub line anchors: #L10 or #L10-L42.
const LINE_FRAGMENT_RE = /^L\d+(?:-L\d+)?$/i;

interface GitHubRepoRef {
	owner: string;
	name: string;
}

function parseGitHubRepoUrl(url: string): GitHubRepoRef | null {
	const cleaned = url
		.trim()
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	const match = cleaned.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)$/);
	if (!match) return null;
	return { owner: match[1], name: match[2] };
}

export function enforceLinkPolicy(content: string, context: LinkPolicyContext = {}): string {
	const fileSet = new Set(context.repoFiles ?? []);
	// Without a file list we can't tell a hallucinated path from a legitimate
	// root-relative link, so skip rewriting entirely.
	if (fileSet.size === 0) return content;

	const github = context.repoUrl ? parseGitHubRepoUrl(context.repoUrl) : null;
	// Fall back to "main" when the repo has no default branch recorded, since
	// the alternative is emitting a broken URL with an empty branch segment.
	const branch =
		context.defaultBranch && context.defaultBranch.length > 0 ? context.defaultBranch : "main";
	const ref = context.commitSha && context.commitSha.length > 0 ? context.commitSha : branch;

	return content.replace(
		ABSOLUTE_PATH_LINK_RE,
		(match, bang: string, label: string, href: string) => {
			// Line-range citations carry a #L10-L42 fragment; split it off before
			// suffix matching and re-attach it to the rewritten URL.
			const hashIndex = href.indexOf("#");
			const path = hashIndex === -1 ? href : href.slice(0, hashIndex);
			const fragment = hashIndex === -1 ? "" : href.slice(hashIndex + 1);

			const suffix = findRepoFileSuffix(path, fileSet);
			if (!suffix) return match;

			if (github) {
				const anchor = fragment ? `#${fragment}` : "";
				const url = `https://github.com/${github.owner}/${github.name}/blob/${ref}/${suffix}${anchor}`;
				return `${bang}[${label}](${url})`;
			}

			// No GitHub URL available — drop the link and render the repo path
			// as inline code so readers still see which file (and lines) is meant.
			const lineSuffix = LINE_FRAGMENT_RE.test(fragment)
				? `:${fragment.replace(/^L/i, "").replace(/-L/i, "-")}`
				: "";
			return `\`${suffix}${lineSuffix}\``;
		},
	);
}
