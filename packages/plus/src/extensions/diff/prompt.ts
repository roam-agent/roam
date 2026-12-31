/**
 * Model-facing copy for the `diff` tool: the description, the system prompt
 * snippet, the guidelines that teach when to compute a diff instead of
 * pasting one, the per-turn diff-request section, and the redirect prompt
 * used when a reply still pastes a ```diff fence instead of calling the tool.
 */

export const DIFF_SECTION_NAME = "diff-request";

export const DIFF_DESCRIPTION =
	"Render the differences between two texts as an inline diff block with a title, change counts, and word-level emphasis. This is the default way to show code diffs or what changed — call it whenever the user asks to see diffs, instead of pasting a ```diff code block or shell diff output in your reply.";

// Upstream prefixes each snippet with "- <name>: "; the snippet itself carries no prefix.
export const DIFF_SNIPPET =
	"diff({ title?, path?, oldText, newText }) — render the changes between two texts as an inline diff block; the default for showing code diffs, instead of pasting a hand-written diff";

export const DIFF_GUIDELINES = [
	"Use the diff tool by default when showing changes: when asked to show code diffs, what changed, or before/after comparisons, call diff instead of writing a ```diff fence or pasting shell diff output in your reply. Only output raw diff text in a fence when the user explicitly asks for a patch to apply (e.g. for git apply).",
	"Copy oldText and newText exactly as they appear (from a read/bash result, not from memory); even one differing character shows up as a change.",
	"Set path when both texts come from one file, so the block header names it and the highlighting uses the right language.",
	"Set title when the comparison is not a single file (for example 'config vs effective', 'before deploy vs after').",
	"One call per file or comparison; when presenting changes across several files, make several diff calls (they can run in parallel in one turn) rather than merging them into one hand-written diff.",
	"Do not call diff when nothing changed between the two texts; say so instead.",
	"Do not repeat the diff in your reply after calling diff; add only what the block cannot show.",
];

/** Turn-specific directive added when the user's prompt explicitly asks for diffs. */
export function buildDiffRequestSection(): string {
	return [
		"The user asked to see diffs. Present every change you want to show with the diff tool, not as a ```diff fence in your reply.",
		"- Call diff once per file or comparison (parallel calls in one turn are fine). If you patched files through bash or scripts, recover the exact before/after text from the originals, backups, or your patch scripts — never reconstruct or abbreviate the text from memory.",
		"- In your text reply, give only a brief summary of the findings; the diff cards show the changes.",
	].join("\n");
}

/** Hidden message appended on a turn that pasted hand-written diff output without calling diff. */
export const DIFF_REDIRECT_PROMPT = [
	"You pasted hand-written diff text instead of calling the diff tool. Render those changes with the diff tool now:",
	"- Call diff once per file or comparison (parallel calls are fine), passing exact oldText and newText read from the files, originals, or patch scripts on disk — not abbreviated text from your summary.",
	"- Then write a brief summary without re-pasting the diffs in a code fence.",
].join("\n");
