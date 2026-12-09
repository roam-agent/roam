/**
 * Character-grid layout of a `text_comment` block: the passage with superscript
 * markers, the note gutter (or stacked notes on narrow terminals), and the
 * expanded notes section. Layout is pure and returns styled rows, so the TUI
 * renderer only paints and the rows can be inspected in tests.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { CommentKind, CommentPlacement, TextCommentDetails, UnplacedComment } from "./types.ts";

/** A run of same-styled text: what the renderer paints. */
export type Segment =
	| { text: string; cls: "text" | "border" | "dim" | "title" | "strong" }
	/** A span, marker, or kind tag of one comment: coloured by its kind. */
	| { text: string; cls: "kind"; kind: CommentKind; bold: boolean };

export type Line = Segment[];

export interface LayoutOptions {
	/** Available terminal columns. */
	cols: number;
	/** Show quoted anchors and comment bodies. */
	expanded: boolean;
}

/** A layout cell: one character, or a run of characters for labels. */
type Cell =
	| { ch: string; role?: "plain" | "dim" | "strong" }
	| { ch: string; role: "span" | "mark" | "tag"; kind: CommentKind };

/** Narrower than this the box stops shrinking. */
const MIN_COLS = 40;
/** Wider than this the box keeps its width and the terminal centers it. */
const MAX_COLS = 120;
/** Below this inner width the notes move under the passage instead of beside it. */
const GUTTER_MIN_INNER = 100;
const GUTTER_MAX = 48;
/** Wrapped code lines are indented so they read as continuations. */
const CODE_INDENT = 2;
const NOTE_INDENT = 2;

export function layoutBlock(details: TextCommentDetails, options: LayoutOptions): Line[] {
	const cols = Math.min(MAX_COLS, Math.max(MIN_COLS, options.cols));
	const inner = cols - 4;
	const hasNotes = details.placed.length > 0;
	const split = splitColumns(inner, hasNotes);
	const passage = wrapCells(markedCells(details), split.passage, details.format);

	const out: Line[] = [topRule(inner, details.title, details.source)];

	if (split.mode === "gutter") {
		const gutterRows = placeLocators(details.placed, passage, split.gutter);
		const height = Math.max(passage.length, gutterRows.length);
		for (let i = 0; i < height; i++) {
			const left = fitCells(passage[i] ?? [], split.passage);
			const cells =
				split.gutter > 0 ? [...left, ...spaceCells(2), ...fitCells(gutterRows[i] ?? [], split.gutter)] : left;
			out.push(frameRow(inner, fitCells(cells, inner)));
		}
		if (options.expanded && hasNotes) appendNoteDetails(out, inner, details.placed);
	} else {
		for (const row of passage) out.push(frameRow(inner, fitCells(row, inner)));
		if (hasNotes) {
			out.push(divider(inner, "notes"));
			appendNoteEntries(out, inner, details.placed, options.expanded);
		}
	}

	if (details.unplaced.length > 0) appendUnplaced(out, inner, details.unplaced);

	out.push([{ text: `╰${"─".repeat(inner + 2)}╯`, cls: "border" }]);
	return out;
}

/** The block as plain text, used in messages and tests. */
export function plainText(lines: Line[]): string {
	return lines.map((line) => line.map((segment) => segment.text).join("")).join("\n");
}

/** 1 → "¹", 12 → "¹²". */
export function superscript(num: number): string {
	const digits = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"];
	return String(num)
		.split("")
		.map((digit) => digits[Number(digit)] ?? digit)
		.join("");
}

function splitColumns(
	inner: number,
	hasNotes: boolean,
): { mode: "gutter" | "stacked"; passage: number; gutter: number } {
	if (!hasNotes || inner < GUTTER_MIN_INNER) return { mode: "stacked", passage: inner, gutter: 0 };
	const gutter = Math.min(GUTTER_MAX, Math.max(40, Math.floor(inner * 0.4)));
	return { mode: "gutter", passage: inner - gutter - 2, gutter };
}

/** The passage as cells: span colours first, then a marker after each anchored span. */
function markedCells(details: TextCommentDetails): Cell[] {
	const cells: Cell[] = [...details.text].map((ch) => ({ ch }));

	for (const placement of details.placed) {
		for (let i = placement.from; i < placement.to && i < cells.length; i++) {
			const cell = cells[i];
			if (cell && cell.role === undefined) cells[i] = { ch: cell.ch, role: "span", kind: placement.kind };
		}
	}

	// Right to left, so an inserted marker never shifts a later insertion offset.
	const byEnd = [...details.placed].sort((a, b) => b.to - a.to);
	for (const placement of byEnd) {
		const at = Math.min(placement.to, cells.length);
		cells.splice(at, 0, { ch: superscript(placement.num), role: "mark", kind: placement.kind });
	}
	return cells;
}

function wrapCells(cells: Cell[], width: number, format: "prose" | "code"): Cell[][] {
	const lines: Cell[][] = [];
	let line: Cell[] = [];
	let used = 0;
	let capacity = width;

	const next = (indent: number): void => {
		lines.push(line);
		line = indent > 0 ? spaceCells(indent) : [];
		used = indent;
		capacity = width - indent;
	};

	for (const cell of cells) {
		if (cell.ch === "\n") {
			next(0);
			continue;
		}
		const size = widthOf(cell);
		if (used + size <= capacity) {
			line.push(cell);
			used += size;
			continue;
		}
		if (format === "prose" && cell.ch === " ") {
			next(0);
			continue;
		}
		if (format === "prose") {
			const cut = lastSpace(line);
			const head = cut >= 0 ? cellsWidth(line.slice(0, cut)) : 0;
			if (cut >= 0 && head >= Math.floor(width / 2)) {
				const rest = line.slice(cut + 1);
				line = line.slice(0, cut);
				next(0);
				line = [...rest];
				used = cellsWidth(rest);
				if (used + size <= capacity) {
					line.push(cell);
					used += size;
					continue;
				}
			}
			next(0);
			line.push(cell);
			used += size;
			continue;
		}
		next(CODE_INDENT);
		line.push(cell);
		used += size;
	}

	lines.push(line);
	while (lines.length > 1 && lines[lines.length - 1]?.length === 0) lines.pop();
	return lines;
}

function lastSpace(line: Cell[]): number {
	for (let i = line.length - 1; i >= 0; i--) {
		if (line[i]?.ch === " ") return i;
	}
	return -1;
}

/** Gutter rows per passage line, pushed down so notes never land on the same row. */
function placeLocators(placed: CommentPlacement[], passage: Cell[][], width: number): (Cell[] | null)[] {
	const slots: (Cell[] | null)[] = passage.map(() => null);
	const lineOf = new Map<string, number>();
	passage.forEach((row, index) => {
		for (const cell of row) {
			if (cell.role === "mark") lineOf.set(cell.ch, index);
		}
	});

	let next = 0;
	for (const placement of placed) {
		const marked = lineOf.get(superscript(placement.num));
		const at = Math.max(marked ?? -1, next);
		const rows = locatorRows(placement, width);
		while (slots.length < at + rows.length) slots.push(null);
		rows.forEach((row, k) => {
			slots[at + k] = row;
		});
		next = at + rows.length + 1;
	}
	while (slots.length < passage.length) slots.push(null);
	return slots;
}

/** Marker, kind tag, and wrapped summary, hanging-indented under the tag. */
function locatorRows(placement: CommentPlacement, width: number): Cell[][] {
	const head: Cell[] = [
		{ ch: superscript(placement.num), role: "mark", kind: placement.kind },
		{ ch: " ", role: "dim" },
		{ ch: placement.kind.toUpperCase(), role: "tag", kind: placement.kind },
		{ ch: " ", role: "dim" },
	];
	const headWidth = cellsWidth(head);
	const body = wrapCells(
		[...placement.summary].map((ch) => ({ ch })),
		Math.max(8, width - headWidth),
		"prose",
	);
	return body.map((row, index) => (index === 0 ? [...head, ...row] : [...spaceCells(headWidth), ...row]));
}

/** Expanded gutter block: the gutter already carries each summary, so only quote and body repeat below. */
function appendNoteDetails(out: Line[], inner: number, placed: CommentPlacement[]): void {
	out.push(divider(inner, "notes"));
	for (const placement of placed) {
		const lead: Cell[] = [
			{ ch: superscript(placement.num), role: "mark", kind: placement.kind },
			{ ch: " ", role: "dim" },
		];
		const leadWidth = cellsWidth(lead);
		const quote = wrapCells(
			[...`"${placement.anchor}"`].map((ch) => ({ ch, role: "dim" as const })),
			inner - NOTE_INDENT - leadWidth,
			"prose",
		);
		quote.forEach((row, index) => {
			const prefix = index === 0 ? [...spaceCells(NOTE_INDENT), ...lead] : spaceCells(NOTE_INDENT + leadWidth);
			out.push(frameRow(inner, fitCells([...prefix, ...row], inner)));
		});
		if (placement.body) {
			const body = wrapCells(
				[...placement.body].map((ch) => ({ ch })),
				inner - NOTE_INDENT * 2,
				"prose",
			);
			for (const row of body) {
				out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT * 2), ...row], inner)));
			}
		}
		out.push(frameRow(inner, []));
	}
}

function appendNoteEntries(out: Line[], inner: number, placed: CommentPlacement[], expanded: boolean): void {
	for (const placement of placed) {
		for (const row of locatorRows(placement, inner - NOTE_INDENT)) {
			out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT), ...row], inner)));
		}
		if (!expanded) continue;
		const quote = wrapCells(
			[...`"${placement.anchor}"`].map((ch) => ({ ch, role: "dim" as const })),
			inner - NOTE_INDENT * 2,
			"prose",
		);
		for (const row of quote) out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT * 2), ...row], inner)));
		if (placement.body) {
			const body = wrapCells(
				[...placement.body].map((ch) => ({ ch })),
				inner - NOTE_INDENT * 2,
				"prose",
			);
			for (const row of body) out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT * 2), ...row], inner)));
		}
		out.push(frameRow(inner, []));
	}
}

function appendUnplaced(out: Line[], inner: number, unplaced: UnplacedComment[]): void {
	out.push(divider(inner, "not shown"));
	const summary = `${String(unplaced.length)} comment${unplaced.length === 1 ? "" : "s"} could not be placed:`;
	for (const row of wrapCells(
		[...summary].map((ch) => ({ ch })),
		inner - NOTE_INDENT,
		"prose",
	)) {
		out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT), ...row], inner)));
	}
	for (const item of unplaced) {
		const text = `"${item.anchor}" — ${item.reason}`;
		const cells = wrapCells(
			[...text].map((ch) => ({ ch, role: "dim" as const })),
			inner - NOTE_INDENT * 2,
			"prose",
		);
		for (const row of cells) out.push(frameRow(inner, fitCells([...spaceCells(NOTE_INDENT * 2), ...row], inner)));
	}
}

function frameRow(inner: number, cells: Cell[]): Line {
	return [{ text: "│ ", cls: "border" }, ...segments(fitCells(cells, inner)), { text: " │", cls: "border" }];
}

function topRule(inner: number, title: string | undefined, source: string | undefined): Line {
	const budget = inner + 4;
	const name = "text_comment";
	const room = Math.max(0, budget - name.length - 16);
	let head = title ? clip(title, room) : "";
	let tail = source ? clip(source, room) : "";

	const headWidth = (): number => (head ? visibleWidth(head) + 2 : 1);
	const tailWidth = (): number => (tail ? visibleWidth(tail) + 2 : 1);
	const fillFor = (): number => budget - 5 - name.length - headWidth() - tailWidth();
	for (let fill = fillFor(); fill < 2 && (tail || head); fill = fillFor()) {
		if (tail) tail = clip(tail, visibleWidth(tail) - (2 - fill));
		else if (head) head = clip(head, visibleWidth(head) - (2 - fill));
	}

	const line: Line = [
		{ text: "╭─ ", cls: "border" },
		{ text: name, cls: "dim" },
	];
	if (head) line.push({ text: ` ${head}`, cls: "title" }, { text: " ", cls: "border" });
	else line.push({ text: " ", cls: "border" });
	line.push({ text: "─".repeat(Math.max(2, fillFor())), cls: "border" });
	if (tail) line.push({ text: ` ${tail} `, cls: "dim" });
	else line.push({ text: " ", cls: "border" });
	line.push({ text: "─╮", cls: "border" });
	return line;
}

function divider(inner: number, label: string): Line {
	if (!label) return [{ text: `├${"─".repeat(inner + 2)}┤`, cls: "border" }];
	const fill = Math.max(2, inner - visibleWidth(label) - 1);
	return [
		{ text: "├─ ", cls: "border" },
		{ text: label, cls: "dim" },
		{ text: ` ${"─".repeat(fill)}┤`, cls: "border" },
	];
}

function clip(text: string, max: number): string {
	if (max <= 1) return "";
	return visibleWidth(text) <= max ? text : truncateToWidth(text, max, "…");
}

type PlainClass = "text" | "border" | "dim" | "title" | "strong";

function segments(cells: Cell[]): Line {
	const line: Line = [];
	let last: Segment | undefined;
	for (const cell of cells) {
		switch (cell.role) {
			case undefined:
			case "plain":
				last = appendPlain(line, last, cell.ch, "text");
				break;
			case "dim":
				last = appendPlain(line, last, cell.ch, "dim");
				break;
			case "strong":
				last = appendPlain(line, last, cell.ch, "strong");
				break;
			case "span":
			case "tag":
				last = appendKind(line, last, cell.ch, cell.kind, false);
				break;
			case "mark":
				last = appendKind(line, last, cell.ch, cell.kind, true);
				break;
		}
	}
	return line;
}

function appendPlain(line: Line, last: Segment | undefined, text: string, cls: PlainClass): Segment {
	if (last && last.cls === cls) {
		last.text += text;
		return last;
	}
	const segment: Segment = { text, cls };
	line.push(segment);
	return segment;
}

function appendKind(line: Line, last: Segment | undefined, text: string, kind: CommentKind, bold: boolean): Segment {
	if (last && last.cls === "kind" && last.kind === kind && last.bold === bold) {
		last.text += text;
		return last;
	}
	const segment: Segment = { text, cls: "kind", kind, bold };
	line.push(segment);
	return segment;
}

function fitCells(cells: Cell[], width: number): Cell[] {
	const out: Cell[] = [];
	let used = 0;
	for (const cell of cells) {
		const size = widthOf(cell);
		if (used + size > width) break;
		out.push(cell);
		used += size;
	}
	if (used < width) out.push({ ch: " ".repeat(width - used), role: "plain" });
	return out;
}

function spaceCells(count: number): Cell[] {
	return count > 0 ? [{ ch: " ".repeat(count), role: "plain" }] : [];
}

/** Terminal columns of one cell, so CJK and emoji passages keep their alignment. */
function widthOf(cell: Cell): number {
	return visibleWidth(cell.ch);
}

function cellsWidth(cells: Cell[]): number {
	let total = 0;
	for (const cell of cells) total += widthOf(cell);
	return total;
}
