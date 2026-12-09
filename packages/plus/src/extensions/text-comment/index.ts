/**
 * roam-text-comment: the `text_comment` tool. Takes a passage plus comments
 * anchored to exact substrings and renders them as one block: the passage with
 * superscript markers, and each comment beside the span it explains.
 */

import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "../../../../coding-agent/src/core/extensions/types.ts";
import { resolveAnchors } from "./anchor.ts";
import { TextCommentBlock } from "./block.ts";
import { superscript } from "./layout.ts";
import { TEXT_COMMENT_DESCRIPTION, TEXT_COMMENT_GUIDELINES, TEXT_COMMENT_SNIPPET } from "./prompt.ts";
import { TextCommentParams } from "./tools.ts";
import { MAX_TEXT_CHARS, TEXT_COMMENT_TOOL_NAME, type TextCommentDetails } from "./types.ts";

export function registerTextComment(pi: ExtensionAPI): void {
	pi.registerTool({
		name: TEXT_COMMENT_TOOL_NAME,
		label: "Annotate Passage",
		description: TEXT_COMMENT_DESCRIPTION,
		promptSnippet: TEXT_COMMENT_SNIPPET,
		promptGuidelines: TEXT_COMMENT_GUIDELINES,
		parameters: TextCommentParams,
		renderShell: "self",

		async execute(_toolCallId, params) {
			const passage = params.text;
			const length = [...passage].length;
			if (passage.trim().length === 0) {
				throw new Error("text_comment needs a non-empty text passage.");
			}
			if (length > MAX_TEXT_CHARS) {
				throw new Error(
					`text_comment text is ${String(length)} characters; the limit is ${String(MAX_TEXT_CHARS)}.`,
				);
			}

			const { placed, unplaced } = resolveAnchors(passage, params.comments);
			if (placed.length === 0) {
				const reasons = unplaced.map((item) => `"${item.anchor}" ${item.reason}`).join("; ");
				throw new Error(`No comment anchor matched text. ${reasons}. Anchors must be exact substrings of text.`);
			}

			const details: TextCommentDetails = {
				title: params.title?.trim() || undefined,
				source: params.source?.trim() || undefined,
				format: params.format ?? "prose",
				text: passage,
				placed,
				unplaced,
			};

			return { content: [{ type: "text" as const, text: summaryText(details) }], details };
		},

		renderCall(params, theme) {
			const parts = [theme.fg("toolTitle", TEXT_COMMENT_TOOL_NAME)];
			const title = params.title?.trim();
			if (title) parts.push(theme.fg("text", title));
			return new Text(parts.join(" "), 0, 0);
		},

		renderResult(result, options, theme) {
			const details = result.details as TextCommentDetails | undefined;
			if (!details) {
				const first = result.content[0];
				const fallback = first && first.type === "text" ? first.text : theme.fg("warning", "No passage");
				return new Text(fallback, 0, 0);
			}
			return new TextCommentBlock(details, options.expanded, theme);
		},
	});
}

/**
 * What the model reads back: it must not repeat the passage, so it gets the
 * placements, which anchors were ambiguous, and which could not be placed.
 */
function summaryText(details: TextCommentDetails): string {
	const chars = [...details.text].length;
	const lines = [
		`${String(details.placed.length)} comment(s) placed on ${String(chars)} characters. The block is rendered in the transcript; do not repeat the passage.`,
	];
	for (const placement of details.placed) {
		lines.push(`${superscript(placement.num)} ${placement.kind}: ${placement.summary}`);
	}
	const repeated = details.placed.filter((placement) => placement.matches > 1);
	if (repeated.length > 0) {
		const list = repeated
			.map(
				(placement) =>
					`"${placement.anchor}" occurs ${String(placement.matches)} times, used ${String(placement.occurrence)}`,
			)
			.join("; ");
		lines.push(`Repeated anchors: ${list}. Set occurrence to pick another match.`);
	}
	if (details.unplaced.length > 0) {
		const list = details.unplaced.map((item) => `"${item.anchor}" (${item.reason})`).join("; ");
		lines.push(`Not placed: ${list}.`);
	}
	return lines.join("\n");
}
