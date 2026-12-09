import { type Static, Type } from "typebox";
import { MAX_COMMENTS, MAX_TEXT_CHARS } from "./types.ts";

const CommentParams = Type.Object({
	anchor: Type.String({
		description:
			"Exact substring of text that this comment explains, copied character for character. Leading and trailing whitespace is ignored.",
	}),
	occurrence: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Which match of a repeated anchor to use (1-based). Defaults to the first match.",
		}),
	),
	kind: Type.Union([Type.Literal("term"), Type.Literal("note"), Type.Literal("risk")], {
		description: "term defines a word or phrase, note adds context, risk flags a caveat or exception.",
	}),
	summary: Type.String({ description: "One short line shown beside the passage, about 40 characters." }),
	body: Type.Optional(Type.String({ description: "Longer explanation, shown when the block is expanded." })),
});

export const TextCommentParams = Type.Object({
	title: Type.Optional(
		Type.String({ description: "Short label for the block, for example the clause or function name." }),
	),
	source: Type.Optional(
		Type.String({ description: "Where the passage comes from: file and line, document and page, or URL." }),
	),
	format: Type.Optional(
		Type.Union([Type.Literal("prose"), Type.Literal("code")], {
			description: "Passage kind. Prose wraps at word boundaries (default); code wraps with indented continuations.",
		}),
	),
	text: Type.String({
		description: `The passage, copied exactly, including newlines. At most ${String(MAX_TEXT_CHARS)} characters.`,
	}),
	comments: Type.Array(CommentParams, {
		description: "One comment per span of the passage you want to explain.",
		minItems: 1,
		maxItems: MAX_COMMENTS,
	}),
});

export type TextCommentParams = Static<typeof TextCommentParams>;
