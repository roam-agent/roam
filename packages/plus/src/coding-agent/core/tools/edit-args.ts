/**
 * Recovery of malformed edit tool arguments, for roam's edit-tool override.
 *
 * The upstream edit tool (`packages/coding-agent/src/core/tools/edit.ts`) accepts
 * `{ path, edits: [{ oldText, newText }] }`. Its `prepareArguments` repairs a
 * stringified `edits`, a lone edit object and the legacy top-level
 * `oldText`/`newText`, but not the shape models produce when they put the file
 * path inside an edit: `{ edits: [{ path, oldText, newText }] }`. Validation then
 * fails with `path: missing`, the tool never runs, and the TUI has no path to
 * read the file from, so it shows the error text and no edit block.
 *
 * Two entry points, one per consumer:
 * - {@link recoverEditArguments} is a `prepareArguments` hook. It runs before
 *   validation, so a malformed call executes instead of bouncing back to the
 *   model for a retry. Well-formed input is returned as the same object, letting
 *   the agent loop keep the original tool call.
 * - {@link getEditPreviewInput} serves renderers: the recovered path and pairs a
 *   diff preview reads from disk, or null when the call names no single file, so
 *   an errored call still renders its block.
 *
 * Every rule has one possible meaning, an ambiguous call is left untouched for
 * validation to report, and the input is never mutated: the loop clones arguments
 * before validating, but the renderer reads the object stored in the message.
 */

/** Path-like keys, in the order they are trusted. */
const PATH_KEYS = ["path", "file_path", "filePath"] as const;

/** One text replacement, as the edit schema describes it. */
interface EditPair {
	oldText: string;
	newText: string;
}

/** Recovered edit arguments: the shape the edit tool validates. */
export interface EditInput {
	path: string;
	edits: EditPair[];
}

/** A plain object (not null, not an array), for reading fields off unvalidated input. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** A usable (non-empty) string field, else undefined. */
function asText(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** The file path an object names under any path-like key. */
function namedPath(value: Record<string, unknown>): string | undefined {
	for (const key of PATH_KEYS) {
		const candidate = asText(value[key]);
		if (candidate !== undefined) return candidate;
	}
	return undefined;
}

/** Parse a JSON string argument; malformed input is not something to repair. */
function parseJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

/**
 * The call's edits in list form, keeping the original array when `edits` already
 * is one: an array as it stands, a lone edit object wrapped, a JSON string
 * parsed, and the legacy top-level pair turned into a single entry.
 */
function editList(args: Record<string, unknown>): unknown[] | undefined {
	const raw = args.edits;
	const value = typeof raw === "string" ? parseJson(raw) : raw;
	if (Array.isArray(value)) return value;
	const single = asRecord(value);
	if (single) return toPair(single) ? [value] : undefined;
	if (raw !== undefined) return undefined;
	const legacy = toPair(args);
	return legacy ? [legacy] : undefined;
}

/** One edit entry as a pair, dropping any path it carries; undefined if unusable. */
function toPair(entry: unknown): EditPair | undefined {
	const value = asRecord(entry);
	if (!value) return undefined;
	const oldText = asText(value.oldText);
	const newText = asText(value.newText);
	if (oldText === undefined || newText === undefined) return undefined;
	return { oldText, newText };
}

/** The path every edit that names one agrees on, else undefined for a split call. */
function agreedPath(list: unknown[]): string | undefined {
	let agreed: string | undefined;
	for (const entry of list) {
		const value = asRecord(entry);
		if (!value) continue;
		const path = namedPath(value);
		if (path === undefined) continue;
		if (agreed !== undefined && agreed !== path) return undefined;
		agreed = path;
	}
	return agreed;
}

/** True when the arguments already are the validated shape, so recovery is a no-op. */
function canonical(args: Record<string, unknown>): boolean {
	if (asText(args.path) === undefined || !Array.isArray(args.edits)) return false;
	return args.edits.every((entry) => {
		const value = asRecord(entry);
		return value !== undefined && namedPath(value) === undefined && toPair(value) !== undefined;
	});
}

/** Recover the validated shape, or undefined when the call names no single file. */
function recover(args: Record<string, unknown>): EditInput | undefined {
	const list = editList(args);
	if (!list || list.length === 0) return undefined;
	// The path is taken from the top level first; only a call that omits it there
	// may have nested one. A `file_path` at the top level is the same mistake.
	const top = asText(args.path) ?? asText(args.file_path);
	const path = top ?? agreedPath(list);
	if (path === undefined) return undefined;
	const edits: EditPair[] = [];
	for (const entry of list) {
		const pair = toPair(entry);
		if (!pair) return undefined;
		edits.push(pair);
	}
	return { path, edits };
}

/**
 * Repair malformed edit arguments before validation. Returns `input` itself when
 * there is nothing to repair, and also when the call is too ambiguous to fix, so
 * validation reports the shape the model actually sent.
 */
export function recoverEditArguments(input: unknown): unknown {
	const args = asRecord(input);
	if (!args || canonical(args)) return input;
	return recover(args) ?? input;
}

/**
 * The path and edit pairs of a call, recovered from any usable shape, or null
 * when none can be read. Renderers use this to draw the edit block of a call that
 * failed, from the file on disk.
 */
export function getEditPreviewInput(args: unknown): EditInput | null {
	const value = asRecord(args);
	if (!value) return null;
	return recover(value) ?? null;
}
