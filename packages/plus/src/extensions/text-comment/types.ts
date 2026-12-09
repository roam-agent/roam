/**
 * Types shared by the `text_comment` tool, its anchor resolver, and the block
 * layout: the model-facing payload, the resolved comment placements, and the
 * structured `details` carried on the tool result.
 */

/** How a comment reads against the passage. */
export type CommentKind = "term" | "note" | "risk";

/** A comment as the model sends it: an exact substring plus optional occurrence. */
export interface CommentInput {
	/** Exact substring of `text`. Leading and trailing whitespace is ignored. */
	anchor: string;
	/** 1-based match to use when `anchor` occurs more than once. Defaults to the first. */
	occurrence?: number;
	kind: CommentKind;
	/** One line shown next to the passage, in the note gutter. */
	summary: string;
	/** Optional detail shown only when the block is expanded. */
	body?: string;
}

/** A comment after anchoring, with its range in the passage. */
export interface CommentPlacement {
	/** 1-based reading-order number, also the superscript marker on the passage. */
	num: number;
	kind: CommentKind;
	summary: string;
	body?: string;
	anchor: string;
	/** Start offset in `text`, counted in characters (not UTF-16 units). */
	from: number;
	/** End offset (exclusive). */
	to: number;
	/** How many times `anchor` occurs in `text`. */
	matches: number;
	/** The occurrence that was used (1-based). */
	occurrence: number;
	/**
	 * Set when another comment claimed part of the same range: the comment keeps
	 * its own number and note, but shares the span and gets no second marker.
	 */
	overlapsWith?: number;
}

/** A comment whose anchor could not be placed. */
export interface UnplacedComment {
	anchor: string;
	kind: CommentKind;
	summary: string;
	reason: string;
}

export const TEXT_COMMENT_TOOL_NAME = "text_comment";
export const MAX_COMMENTS = 12;
export const MAX_TEXT_CHARS = 6000;
/** Structured `details` carried on the text_comment tool result. */
export interface TextCommentDetails {
	title?: string;
	source?: string;
	format: "prose" | "code";
	text: string;
	/** Comments placed on the passage, in reading order. */
	placed: CommentPlacement[];
	/** Comments whose anchor could not be placed. */
	unplaced: UnplacedComment[];
}
