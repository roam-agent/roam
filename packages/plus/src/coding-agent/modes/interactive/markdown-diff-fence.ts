/**
 * Fancy rendering for ```diff fences in chat markdown (assistant/user
 * messages), prototype of the roam-fancy-diff look for code blocks the model
 * emits as text rather than as edit/write tool calls.
 *
 * A ```diff fence carries unified-diff text (---/+++/@@/+/-), which the
 * Markdown component would otherwise hand to cli-highlight's generic diff
 * grammar: no title, no stats, no word-level emphasis. This module parses the
 * unified diff and renders it the way roam-fancy-diff renders tool diffs, but
 * with a "diff" title instead of the edit/write tool title:
 *
 *   diff  src/foo.ts  +2 −1  typescript     ← header: bold title, path, stats, language badge
 *     10 import { Bar } from "./bar.ts"     ← context: dim gutter, highlighted body
 *   - 12   const x = old_value              ← removed: soft row fill, word fill on changes
 *   + 12   const x = new_value              ← added: same
 *     ⋮                                     ← collapsed context run
 *
 * The line-styling primitives (diffFill/styledDiffLine/renderWordDiffPair) are
 * a port of packages/plus-cli/src/extensions/fancy-diff/fancy-diff.ts, which
 * cannot be imported here (plus-cli depends on plus, not the other way
 * around). Re-sync mechanically if that file changes.
 *
 * Integration: the interactive-mode wrapper prototype-patches
 * getMarkdownThemeWithSettings and routes MarkdownTheme.highlightCode through
 * {@link withDiffFenceHighlighting}; every Markdown component the interactive
 * mode constructs (streaming and settled assistant messages, custom/user
 * messages, the hotkeys sheet) picks the wrapper up through the theme.
 */

import { type Color, mixColors, rgbColor } from "@earendil-works/pi-tui";
import * as Diff from "diff";
import { renderToolPath, replaceTabs } from "../../../../../coding-agent/src/core/tools/render-utils.ts";
import {
	getLanguageFromPath,
	highlightCode,
	type Theme,
	type ThemeColor,
} from "../../../../../coding-agent/src/modes/interactive/theme/theme.ts";

/** One parsed fence line. Numbers are 1-based file lines, null outside hunks. */
interface FenceLine {
	kind: "context" | "added" | "removed";
	oldNum: number | null;
	newNum: number | null;
	content: string;
}

/** One file section of a fence (a unified diff may carry several). */
interface FenceFile {
	path: string | null;
	lines: FenceLine[];
}

interface DiffStats {
	added: number;
	removed: number;
}

/** Context lines kept at each end of a collapsed run. */
const MAX_CONTEXT = 3;

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Strip git's a/ b/ prefixes and quotes from a ---/+++ path operand. */
function stripDiffPrefix(operand: string): string {
	let path = operand.trim();
	if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
	return path.replace(/^[ab]\//, "");
}

/**
 * Parse unified-diff fence text into per-file line lists, or undefined when
 * the fence carries no hunks (then the caller falls back to plain
 * highlighting — a fence labeled diff that is not a diff is prose).
 */
function parseUnifiedDiff(code: string): FenceFile[] | undefined {
	const files: FenceFile[] = [];
	let current: FenceFile | undefined;
	let oldNum = 0;
	let newNum = 0;
	let inHunk = false;
	let pendingOldPath: string | null = null;

	const ensureFile = (): FenceFile => {
		if (!current) {
			current = { path: null, lines: [] };
			files.push(current);
		}
		return current;
	};

	for (const raw of code.split("\n")) {
		// Section and hunk headers are recognized before the in-hunk gate: a
		// hunk's last line leaves inHunk armed, and the next section's headers
		// would otherwise be consumed as a malformed hunk line.
		const hunk = raw.match(HUNK_HEADER);
		if (hunk) {
			ensureFile();
			oldNum = Number(hunk[1]);
			newNum = Number(hunk[2]);
			inHunk = true;
			continue;
		}
		if (raw.startsWith("diff --git ")) {
			// A new file section starts when the previous one carried changes.
			if (current && current.lines.length > 0) current = undefined;
			inHunk = false;
			pendingOldPath = null;
			continue;
		}
		if (raw.startsWith("--- ")) {
			const file = ensureFile();
			const operand = raw.slice(4);
			pendingOldPath = operand === "/dev/null" ? null : stripDiffPrefix(operand);
			if (!file.path) file.path = pendingOldPath;
			inHunk = false;
			continue;
		}
		if (raw.startsWith("+++ ")) {
			const file = ensureFile();
			const operand = raw.slice(4);
			if (operand !== "/dev/null") file.path = stripDiffPrefix(operand);
			else if (pendingOldPath) file.path = pendingOldPath;
			inHunk = false;
			continue;
		}
		if (!inHunk) continue; // index/mode headers and other noise between sections
		const marker = raw[0];
		if (marker === "\\") continue; // "\ No newline at end of file"
		if (marker === " ") {
			ensureFile().lines.push({ kind: "context", oldNum, newNum, content: raw.slice(1) });
			oldNum++;
			newNum++;
		} else if (marker === "+") {
			ensureFile().lines.push({ kind: "added", oldNum: null, newNum, content: raw.slice(1) });
			newNum++;
		} else if (marker === "-") {
			ensureFile().lines.push({ kind: "removed", oldNum, newNum: null, content: raw.slice(1) });
			oldNum++;
		} else {
			inHunk = false; // malformed line ends the hunk
		}
	}

	const withChanges = files.filter((file) => file.lines.some((line) => line.kind !== "context"));
	return withChanges.length > 0 ? withChanges : undefined;
}

function fileStats(file: FenceFile): DiffStats {
	let added = 0;
	let removed = 0;
	for (const line of file.lines) {
		if (line.kind === "added") added++;
		else if (line.kind === "removed") removed++;
	}
	return { added, removed };
}

/** `+N −M` in the diff colors; empty when there is nothing to report. */
function formatDiffStats(stats: DiffStats, theme: Theme): string {
	const parts: string[] = [];
	if (stats.added > 0) parts.push(theme.fg("toolDiffAdded", `+${stats.added}`));
	if (stats.removed > 0) parts.push(theme.fg("toolDiffRemoved", `−${stats.removed}`));
	return parts.join(" ");
}

/**
 * Block header, same shape as the edit/write tool header but titled "diff":
 * bold title, path linked against the session cwd, change stats, language
 * badge from the path.
 */
function formatFenceHeader(path: string | null, theme: Theme, cwd: string, stats: DiffStats): string {
	let text = theme.fg("toolTitle", theme.bold("diff"));
	if (path) text += ` ${renderToolPath(path, theme, cwd)}`;
	const statsText = formatDiffStats(stats, theme);
	if (statsText) text += `  ${statsText}`;
	const lang = path ? getLanguageFromPath(path) : undefined;
	if (lang) text += `  ${theme.fg("muted", lang)}`;
	return text;
}

/** Highlight one plain body fragment; falls back to the raw text. */
function highlightFragment(text: string, lang: string): string {
	return highlightCode(text, lang)[0] ?? text;
}

/** The color a diff fill is mixed toward: black on dark themes, white on light ones. */
function fillBase(theme: Theme): Color {
	return theme.appearance === "light" ? rgbColor(255, 255, 255) : rgbColor(0, 0, 0);
}

/**
 * Background fill for a changed line: `line` is a soft full-row tint, `word` a
 * stronger fill on the actually-changed chunks. Port of fancy-diff.ts.
 */
function diffFill(kind: "added" | "removed", theme: Theme, strength: "line" | "word"): Color {
	const token = kind === "added" ? "toolDiffAdded" : "toolDiffRemoved";
	return mixColors(theme.colors[token], fillBase(theme), strength === "line" ? 0.85 : 0.55);
}

/** Word-level emphasis for a 1:1 replacement pair. Port of fancy-diff.ts. */
function renderWordDiffPair(
	oldContent: string,
	newContent: string,
	lang: string | undefined,
	theme: Theme,
): { removedBody: string; addedBody: string } {
	const wordDiff = Diff.diffWords(oldContent, newContent);
	const removedFill = diffFill("removed", theme, "word");
	const addedFill = diffFill("added", theme, "word");
	let removedBody = "";
	let addedBody = "";
	let isFirstRemoved = true;
	let isFirstAdded = true;

	const style = (chunk: string, fill: Color | undefined): string => {
		if (!lang) return theme.inverse(chunk);
		const emphasized = theme.bold(highlightFragment(chunk, lang));
		return fill ? theme.style(emphasized, { bg: fill }) : emphasized;
	};
	const plain = (chunk: string): string => (lang ? highlightFragment(chunk, lang) : chunk);

	for (const part of wordDiff) {
		if (part.removed) {
			let value = part.value;
			if (isFirstRemoved) {
				const leadingWs = value.match(/^(\s*)/)?.[1] ?? "";
				value = value.slice(leadingWs.length);
				removedBody += lang ? highlightFragment(leadingWs, lang) : leadingWs;
				isFirstRemoved = false;
			}
			if (value) removedBody += style(value, removedFill);
		} else if (part.added) {
			let value = part.value;
			if (isFirstAdded) {
				const leadingWs = value.match(/^(\s*)/)?.[1] ?? "";
				value = value.slice(leadingWs.length);
				addedBody += lang ? highlightFragment(leadingWs, lang) : leadingWs;
				isFirstAdded = false;
			}
			if (value) addedBody += style(value, addedFill);
		} else {
			removedBody += plain(part.value);
			addedBody += plain(part.value);
		}
	}
	return { removedBody, addedBody };
}

function lineKindColor(kind: "context" | "added" | "removed"): ThemeColor {
	if (kind === "added") return "toolDiffAdded";
	if (kind === "removed") return "toolDiffRemoved";
	return "toolDiffContext";
}

const RESET_BG = "\x1b[49m";

/** Opening background SGR for a fill color (taken from theme.style by stripping its closer). */
function fillOpenAnsi(theme: Theme, fill: Color): string {
	return theme.style("", { bg: fill }).slice(0, -RESET_BG.length);
}

/**
 * Assemble one styled diff line: marker + gutter + body over a soft row fill,
 * preserving alignment. Port of fancy-diff.ts.
 */
function styledDiffLine(marker: string, kind: FenceLine["kind"], gutter: string, body: string, theme: Theme): string {
	const line = `${theme.fg(lineKindColor(kind), marker)} ${theme.fg("dim", gutter)} ${body}`;
	if (kind === "context") return line;
	const fill = diffFill(kind, theme, "line");
	const open = fillOpenAnsi(theme, fill);
	return `${open}${line.split(RESET_BG).join(open)}${RESET_BG}`;
}

/** True for context lines kept when a long run is collapsed. Runs longer than
 * 2*MAX_CONTEXT collapse to the MAX_CONTEXT lines nearest a change: a leading
 * run keeps its tail, a trailing run keeps its head, a middle run keeps both
 * ends (the parts a reader needs to locate the change). */
function keptContextIndices(lines: FenceLine[]): Set<number> {
	const kept = new Set<number>();
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].kind !== "context" || kept.has(i)) continue;
		let runEnd = i;
		while (runEnd + 1 < lines.length && lines[runEnd + 1].kind === "context") runEnd++;
		const runLength = runEnd - i + 1;
		const keep = (from: number, to: number) => {
			for (let j = from; j <= to; j++) kept.add(j);
		};
		if (runLength <= MAX_CONTEXT * 2) {
			keep(i, runEnd);
		} else if (i === 0 && runEnd < lines.length - 1) {
			keep(runEnd - MAX_CONTEXT + 1, runEnd);
		} else if (runEnd === lines.length - 1 && i > 0) {
			keep(i, i + MAX_CONTEXT - 1);
		} else {
			keep(i, i + MAX_CONTEXT - 1);
			keep(runEnd - MAX_CONTEXT + 1, runEnd);
		}
		i = runEnd;
	}
	return kept;
}

/** Render one file section's body lines (markers, gutter, fills, word pairs, collapsed runs). */
function renderFileBody(file: FenceFile, theme: Theme, gutterWidth: number): string[] {
	const lang = file.path ? getLanguageFromPath(file.path) : undefined;
	const kept = keptContextIndices(file.lines);
	const out: string[] = [];

	const gutterFor = (line: FenceLine): string => {
		const num = line.kind === "removed" ? line.oldNum : line.newNum;
		return String(num ?? "").padStart(gutterWidth);
	};
	const plainBody = (line: FenceLine): string =>
		lang
			? highlightFragment(replaceTabs(line.content), lang)
			: theme.fg(lineKindColor(line.kind), replaceTabs(line.content));

	let i = 0;
	while (i < file.lines.length) {
		const line = file.lines[i];
		if (line.kind === "context" && !kept.has(i)) {
			// Collapsed run: one quiet ellipsis at its start, then skip to the kept tail.
			if (!out[out.length - 1]?.includes("⋮")) {
				out.push(theme.fg("muted", theme.italic(`${" ".repeat(gutterWidth)}  ⋮`)));
			}
			i++;
			continue;
		}
		if (line.kind === "removed") {
			// Collect the removed run and any added run that follows it.
			const removed: FenceLine[] = [];
			while (i < file.lines.length && file.lines[i].kind === "removed") removed.push(file.lines[i++]);
			const added: FenceLine[] = [];
			while (i < file.lines.length && file.lines[i].kind === "added") added.push(file.lines[i++]);
			if (added.length === removed.length) {
				for (let j = 0; j < removed.length; j++) {
					const pair = renderWordDiffPair(removed[j].content, added[j].content, lang, theme);
					out.push(styledDiffLine("-", "removed", gutterFor(removed[j]), pair.removedBody, theme));
					out.push(styledDiffLine("+", "added", gutterFor(added[j]), pair.addedBody, theme));
				}
			} else {
				for (const r of removed) out.push(styledDiffLine("-", "removed", gutterFor(r), plainBody(r), theme));
				for (const a of added) out.push(styledDiffLine("+", "added", gutterFor(a), plainBody(a), theme));
			}
			continue;
		}
		out.push(styledDiffLine(line.kind === "added" ? "+" : " ", line.kind, gutterFor(line), plainBody(line), theme));
		i++;
	}
	return out;
}

/**
 * Render a ```diff fence's unified diff as fancy block lines, or undefined
 * when the fence is not a parseable diff (caller falls back to the base
 * highlighter). The returned lines are styled for the Markdown component's
 * highlightCode slot: it adds the codeBlockIndent to each and wraps at the
 * component width like any code block.
 */
export function renderDiffFence(code: string, theme: Theme, cwd: string): string[] | undefined {
	const files = parseUnifiedDiff(code);
	if (!files) return undefined;

	let maxNum = 1;
	for (const file of files) {
		for (const line of file.lines) {
			const num = line.kind === "removed" ? line.oldNum : line.newNum;
			if (num != null) maxNum = Math.max(maxNum, num);
		}
	}
	const gutterWidth = String(maxNum).length;

	const out: string[] = [];
	for (const file of files) {
		if (out.length > 0) out.push(""); // blank line between file sections
		out.push(formatFenceHeader(file.path, theme, cwd, fileStats(file)));
		out.push(...renderFileBody(file, theme, gutterWidth));
	}
	return out;
}

/**
 * MarkdownTheme.highlightCode wrapper: ```diff fences render as fancy diff
 * blocks (title "diff"), every other fence delegates to `base`. When `base`
 * is undefined the fallback is the theme's plain mdCodeBlock coloring,
 * matching upstream's no-highlighter branch.
 */
export function withDiffFenceHighlighting(
	base: ((code: string, lang?: string) => string[]) | undefined,
	theme: Theme,
	cwd: string,
): (code: string, lang?: string) => string[] {
	return (code: string, lang?: string): string[] => {
		if (lang === "diff") {
			const rendered = renderDiffFence(code, theme, cwd);
			if (rendered) return rendered;
		}
		if (base) return base(code, lang);
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	};
}
