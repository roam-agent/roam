/**
 * Types shared by the `diff` tool: the model-facing parameter shape, the
 * computed-diff result, and the structured `details` carried on the tool
 * result, which hosts (TUI renderer, desktop diff card) read back.
 */

/** Tool name; also the desktop's FOLD_EXEMPT key for the rendered block. */
export const DIFF_TOOL_NAME = "diff";

/**
 * Character cap on either input text. A diff of a whole large file is
 * unreadable in a chat block; the model should diff the relevant region.
 */
export const MAX_TEXT_CHARS = 20_000;

/** The structured `details` payload of a diff tool result. */
export interface DiffDetails {
	/** Optional label shown in the block header. */
	title?: string;
	/** Optional file path the texts belong to; drives the header and language highlighting. */
	path?: string;
	/** The computed unified diff (`---`/`+++`/`@@`/`+`/`-`), rendered by hosts. */
	text: string;
	/** Changed-line counts, for the model-readable summary. */
	added: number;
	removed: number;
}
