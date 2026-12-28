/**
 * Model-facing copy for the `diff` tool: the description, the system prompt
 * snippet, and the guidelines that teach when to compute a diff instead of
 * pasting one.
 */

export const DIFF_DESCRIPTION =
	"Render the differences between two texts as an inline diff block with a title, change counts, and word-level emphasis. Use it when asked to show what changed, to compare two versions of a file or snippet, or when a review needs the exact changes next to each other.";

export const DIFF_SNIPPET =
	"- diff({ title?, path?, oldText, newText }) — render the changes between two texts as an inline diff block; use instead of pasting a hand-written diff";

export const DIFF_GUIDELINES = [
	"Copy oldText and newText exactly as they appear (from a read/bash result, not from memory); even one differing character shows up as a change.",
	"Set path when both texts come from one file, so the block header names it and the highlighting uses the right language.",
	"Set title when the comparison is not a single file (for example 'config vs effective', 'before deploy vs after').",
	"One call per file or comparison; do not concatenate several files into one oldText/newText pair.",
	"Do not call diff when nothing changed between the two texts; say so instead.",
	"Do not repeat the diff in your reply after calling diff; add only what the block cannot show.",
];
