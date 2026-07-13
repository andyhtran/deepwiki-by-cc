/**
 * Given an absolute-looking path like `/foo/bar/src/util.ts` and the set of
 * known repo files, return the longest suffix of the path that exactly
 * matches a repo file (here: `src/util.ts`). Returns null for
 * protocol-relative URLs (`//...`) and when no suffix matches — meaning the
 * link is probably a legitimate root-relative URL (e.g. `/docs/section`) and
 * should be left untouched.
 *
 * Shared by the server-side link policy and the client-side markdown
 * renderer so their matching never drifts apart.
 */
export function findRepoFileSuffix(path: string, fileSet: Set<string>): string | null {
	if (!path.startsWith("/") || path.startsWith("//")) return null;
	const trimmed = path.replace(/^\/+/, "");
	if (!trimmed) return null;
	const parts = trimmed.split("/");
	for (let i = 0; i < parts.length; i++) {
		const suffix = parts.slice(i).join("/");
		if (fileSet.has(suffix)) return suffix;
	}
	return null;
}
