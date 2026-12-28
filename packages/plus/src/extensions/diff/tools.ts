import { type Static, Type } from "typebox";
import { MAX_TEXT_CHARS } from "./types.ts";

export const DiffParams = Type.Object({
	title: Type.Optional(
		Type.String({ description: "Short label for the block, for example the file or comparison name." }),
	),
	path: Type.Optional(
		Type.String({
			description: "File path the two texts belong to; shown in the block header and used for highlighting.",
		}),
	),
	oldText: Type.String({
		description: `The original text, copied exactly, including newlines. At most ${String(MAX_TEXT_CHARS)} characters.`,
	}),
	newText: Type.String({
		description: `The changed text, copied exactly, including newlines. At most ${String(MAX_TEXT_CHARS)} characters.`,
	}),
});

export type DiffParams = Static<typeof DiffParams>;
