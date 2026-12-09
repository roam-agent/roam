/**
 * Resolves each comment's exact anchor substring to a character range in the
 * passage: picks the requested occurrence, orders the comments in reading
 * order, and reports the anchors that could not be placed.
 */

import type { CommentInput, CommentPlacement, UnplacedComment } from "./types.ts";

export interface ResolveResult {
	placed: CommentPlacement[];
	unplaced: UnplacedComment[];
}

export function resolveAnchors(text: string, comments: CommentInput[]): ResolveResult {
	const chars = [...text];
	const found: { comment: CommentInput; from: number; to: number; matches: number; occurrence: number }[] = [];
	const unplaced: UnplacedComment[] = [];

	for (const comment of comments) {
		const anchor = comment.anchor.trim();
		if (anchor.length === 0) {
			unplaced.push({ ...pick(comment), reason: "anchor is empty" });
			continue;
		}
		const pattern = [...anchor];
		const starts = findStarts(chars, pattern);
		if (starts.length === 0) {
			unplaced.push({ ...pick(comment), reason: "anchor does not occur in the passage" });
			continue;
		}
		const occurrence = comment.occurrence ?? 1;
		if (occurrence > starts.length) {
			unplaced.push({
				...pick(comment),
				reason: `anchor occurs ${String(starts.length)} time(s); occurrence ${String(occurrence)} requested`,
			});
			continue;
		}
		const from = starts[occurrence - 1] ?? 0;
		found.push({ comment, from, to: from + pattern.length, matches: starts.length, occurrence });
	}

	found.sort((a, b) => a.from - b.from || a.to - b.to);

	const placed: CommentPlacement[] = [];
	let coveredTo = -1;
	let coveredNum = 0;
	for (const item of found) {
		const num = placed.length + 1;
		const overlapsWith = item.from < coveredTo ? coveredNum : undefined;
		if (item.to > coveredTo) {
			coveredTo = item.to;
			coveredNum = num;
		}
		placed.push({
			num,
			kind: item.comment.kind,
			summary: item.comment.summary.trim(),
			body: item.comment.body?.trim() || undefined,
			anchor: item.comment.anchor.trim(),
			from: item.from,
			to: item.to,
			matches: item.matches,
			occurrence: item.occurrence,
			overlapsWith,
		});
	}

	return { placed, unplaced };
}

function pick(comment: CommentInput): { anchor: string; kind: UnplacedComment["kind"]; summary: string } {
	return { anchor: comment.anchor.trim(), kind: comment.kind, summary: comment.summary.trim() };
}

/** Every start offset where `pattern` occurs in `chars`, overlapping matches included. */
function findStarts(chars: string[], pattern: string[]): number[] {
	const starts: number[] = [];
	for (let from = 0; from <= chars.length - pattern.length; from++) {
		let hit = true;
		for (let k = 0; k < pattern.length; k++) {
			if (chars[from + k] !== pattern[k]) {
				hit = false;
				break;
			}
		}
		if (hit) starts.push(from);
	}
	return starts;
}
