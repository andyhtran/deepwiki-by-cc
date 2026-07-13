import type Database from "better-sqlite3";
import { detectAgenticInfrastructureFailure, detectAgenticRefusal } from "../ai/page-validation.js";

export interface BackfillResult {
	pagesFlagged: number;
	wikisFlagged: number;
}

/**
 * Classify a stored page the way per-job validation now classifies fresh
 * output. Only content that is unusable (empty, agent-couldn't-read-repo,
 * refusal prose) is flagged — mermaid issues are cosmetic and handled by
 * display-time sanitization, so they don't invalidate stored pages.
 */
export function classifyLegacyPage(content: string | null): string | null {
	if (!content || !content.trim()) return "empty content";
	const infra = detectAgenticInfrastructureFailure(content);
	if (infra) return `repository inspection failed (${infra.slice(0, 120)})`;
	const refusal = detectAgenticRefusal(content);
	if (refusal) return `agent refusal prose (${refusal.slice(0, 120)})`;
	return null;
}

/**
 * One-time migration: wikis generated before per-job validation may be
 * marked completed while holding unusable pages. Flag those pages as failed
 * and downgrade their wikis to failed so the existing resume flow can
 * regenerate exactly the bad pages. Page content is never modified.
 */
export function backfillPageValidation(db: Database.Database): BackfillResult {
	const pages = db
		.prepare("SELECT id, content FROM wiki_pages WHERE status = 'completed'")
		.all() as { id: number; content: string | null }[];

	const flagPage = db.prepare(
		"UPDATE wiki_pages SET status = 'failed', error_message = ?, updated_at = datetime('now') WHERE id = ?",
	);

	let pagesFlagged = 0;
	for (const page of pages) {
		const issue = classifyLegacyPage(page.content);
		if (!issue) continue;
		flagPage.run(`Flagged by validation backfill: ${issue}`, page.id);
		pagesFlagged++;
	}

	// Restore the invariant "completed wiki ⇒ every page completed", covering
	// both pages flagged above and pages that already sat failed/pending under
	// a completed wiki from before validation existed.
	const wikiResult = db
		.prepare(
			`UPDATE wikis SET status = 'failed', updated_at = datetime('now')
			 WHERE status = 'completed'
			 AND id IN (SELECT DISTINCT wiki_id FROM wiki_pages WHERE status != 'completed')`,
		)
		.run();

	return { pagesFlagged, wikisFlagged: Number(wikiResult.changes) };
}
