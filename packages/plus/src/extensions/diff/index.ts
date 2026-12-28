/**
 * roam-diff: the `diff` tool. Takes two texts (typically two versions of a
 * file or snippet the model is holding), computes the unified diff, and
 * renders it as one fancy block — same look as the roam-fancy-diff edit/write
 * tool blocks, but titled `diff`. The TUI renders the result through the
 * shared markdown-diff-fence renderer; SDK/desktop hosts read the structured
 * `details` (see types.ts) and render their own diff card.
 */

import { Text } from "@earendil-works/pi-tui";
import * as Diff from "diff";
import type { ExtensionAPI } from "../../../../coding-agent/src/core/extensions/types.ts";
import { renderDiffFence } from "../../coding-agent/modes/interactive/markdown-diff-fence.ts";
import { DIFF_DESCRIPTION, DIFF_GUIDELINES, DIFF_SNIPPET } from "./prompt.ts";
import { DiffParams } from "./tools.ts";
import { DIFF_TOOL_NAME, type DiffDetails, MAX_TEXT_CHARS } from "./types.ts";

export function registerDiff(pi: ExtensionAPI): void {
	pi.registerTool({
		name: DIFF_TOOL_NAME,
		label: "Show Diff",
		description: DIFF_DESCRIPTION,
		promptSnippet: DIFF_SNIPPET,
		promptGuidelines: DIFF_GUIDELINES,
		parameters: DiffParams,
		renderShell: "self",

		async execute(_toolCallId, params) {
			const oldLength = [...params.oldText].length;
			const newLength = [...params.newText].length;
			if (oldLength > MAX_TEXT_CHARS || newLength > MAX_TEXT_CHARS) {
				throw new Error(
					`diff inputs are ${String(oldLength)} and ${String(newLength)} characters; the limit is ${String(MAX_TEXT_CHARS)} each. Diff the relevant region instead.`,
				);
			}

			const patch = computeUnifiedDiff(params.path?.trim() || undefined, params.oldText, params.newText);
			if (!patch) {
				return {
					content: [
						{ type: "text" as const, text: "oldText and newText are identical; there is no diff to render." },
					],
					details: undefined,
				};
			}

			const details: DiffDetails = {
				title: params.title?.trim() || undefined,
				path: params.path?.trim() || undefined,
				text: patch.text,
				added: patch.added,
				removed: patch.removed,
			};
			return {
				content: [
					{
						type: "text" as const,
						text: `Diff rendered: +${String(patch.added)} −${String(patch.removed)}. The block is shown in the transcript; do not repeat the diff.`,
					},
				],
				details,
			};
		},

		renderCall(params, theme) {
			const parts = [theme.fg("toolTitle", DIFF_TOOL_NAME)];
			const title = params.title?.trim();
			if (title) parts.push(theme.fg("text", title));
			const path = params.path?.trim();
			if (path) parts.push(theme.fg("muted", path));
			return new Text(parts.join(" "), 0, 0);
		},

		renderResult(result, _options, theme, context) {
			const details = result.details as DiffDetails | undefined;
			if (!details) {
				const first = result.content[0];
				const fallback = first && first.type === "text" ? first.text : theme.fg("warning", "No diff");
				return new Text(fallback, 0, 0);
			}
			const lines = renderDiffFence(details.text, theme, context.cwd);
			if (!lines) return new Text(details.text, 0, 0);
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}

/**
 * Compute the unified diff of two texts as renderable fence text, or undefined
 * when they are identical. Hunk headers carry 1-based starts and counts; the
 * `---`/`+++` operands are the path (or `before`/`after`) so hosts can name
 * and highlight the block.
 */
function computeUnifiedDiff(
	path: string | undefined,
	oldText: string,
	newText: string,
): { text: string; added: number; removed: number } | undefined {
	const oldName = path ?? "before";
	const newName = path ?? "after";
	const patch = Diff.structuredPatch(oldName, newName, oldText, newText, "", "", { context: 3 });
	if (patch.hunks.length === 0) return undefined;

	let added = 0;
	let removed = 0;
	const lines = [`--- ${oldName}`, `+++ ${newName}`];
	for (const hunk of patch.hunks) {
		lines.push(
			`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`,
		);
		for (const line of hunk.lines) {
			lines.push(line);
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
	}
	return { text: lines.join("\n"), added, removed };
}
