/**
 * Detection helpers for defaulting to the `diff` tool: spotting user prompts
 * that ask to see code diffs (for a targeted prompt section), spotting asks
 * for raw patch output (where a fence IS the deliverable), and spotting
 * hand-written diff text (```diff fences or raw unified-diff hunks) in an
 * assistant reply (for the language-neutral turn_end redirect backstop).
 */

const DIFF_REQUEST_PATTERNS = [
	// "show me the diff", "show code diffs", "show the diff of X"
	/\bshow\b[^\n.!?]{0,40}\bdiffs?\b/i,
	/\b(?:present|display|render|print)\b[^\n.!?]{0,30}\bdiffs?\b/i,
	/\b(?:see|view)\b[^\n.!?]{0,20}\bdiffs?\b/i,
	/\bwhat(?:'s| is|s)? changed\b/i,
	/\bcode diffs?\b/i,
	/\bdiffs?\s+(?:of|for|between)\b/i,
	// Chinese asks for diffs / differences
	/(?:展示|显示|查看|看|给出|列出|输出)[^\n。！？]{0,15}(?:diff|差异)/i,
	/(?:代码差异|差异对比|改动对比|前后对比)/i,
];

const RAW_PATCH_PATTERNS = [
	/\bgit apply\b/i,
	/\bpatch\s+-p\d/i,
	/\braw (?:patch|diff)\b/i,
	/\bpatch file\b/i,
	/\.patch\b/i,
];

const DIFF_FENCE_RE = /(?:^|\n)(`{3,}|~{3,})[ \t]*diff\b[^\n]*\n([\s\S]*?)\n\1(?:\n|$)/gi;
// Non-diff fences may legitimately quote unified-diff syntax as example text.
const NON_DIFF_FENCE_RE = /(?:^|\n)(`{3,}|~{3,})(?![ \t]*diff\b)[^\n]*\n[\s\S]*?\n\1(?=\n|$)/gi;
const HUNK_HEADER_RE = /^[ \t]*@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const MAX_HUNK_BODY_LINES = 80;

/** True when the user prompt explicitly asks to be shown diffs. */
export function isDiffRequestPrompt(prompt: string): boolean {
	return DIFF_REQUEST_PATTERNS.some((pattern) => pattern.test(prompt));
}

/** True when the user explicitly wants raw patch text (e.g. to feed git apply). */
export function wantsRawPatch(prompt: string): boolean {
	return RAW_PATCH_PATTERNS.some((pattern) => pattern.test(prompt));
}

/**
 * True when markdown contains hand-written diff output: either a ```diff /
 * ~~~diff fence with +/- change lines, or a raw unfenced unified-diff hunk.
 * Used by the turn_end backstop, so detection is independent of the language
 * the user prompted in.
 */
export function containsDiffOutput(markdown: string): boolean {
	for (const match of markdown.matchAll(DIFF_FENCE_RE)) {
		const body = match[2] ?? "";
		// Ignore fences that only carry ---/+++ file headers with no changed lines.
		if (/^[-+](?![-+])/m.test(body)) return true;
	}
	return containsUnfencedHunk(markdown.replace(NON_DIFF_FENCE_RE, "\n"));
}

function containsUnfencedHunk(text: string): boolean {
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (!HUNK_HEADER_RE.test(lines[i] ?? "")) continue;
		let added = 0;
		let removed = 0;
		let context = 0;
		let nonDiffRun = 0;
		const limit = Math.min(lines.length, i + 1 + MAX_HUNK_BODY_LINES);
		for (let j = i + 1; j < limit; j++) {
			const line = lines[j] ?? "";
			if (line.startsWith("@@ ") || line.startsWith("#") || /^(`{3,}|~{3,})/.test(line)) break;
			if (line.startsWith("+") && !line.startsWith("+++ ")) {
				added++;
				nonDiffRun = 0;
			} else if (line.startsWith("-") && !line.startsWith("--- ")) {
				removed++;
				nonDiffRun = 0;
			} else if (line.startsWith(" ") || line.startsWith("\\")) {
				context++;
				nonDiffRun = 0;
			} else if (line === "") {
				nonDiffRun = 0;
			} else if (++nonDiffRun >= 2) {
				break;
			}
		}
		// Require either an addition or a removal anchored in context so that
		// ordinary markdown bullet lists (- item) after a header never match.
		if (added > 0 || (removed > 0 && context > 0)) return true;
	}
	return false;
}
