/**
 * Tests for the ```diff fence renderer: unified-diff fence text in chat
 * markdown renders as a fancy diff block titled "diff" (path, stats, language
 * badge, markers, word-level emphasis), non-diff fences fall through to the
 * base highlighter.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "vitest";
import { initTheme, theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
import {
	renderDiffFence,
	withDiffFenceHighlighting,
} from "../../src/coding-agent/modes/interactive/markdown-diff-fence.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const SIMPLE_DIFF = [
	"--- a/src/foo.ts",
	"+++ b/src/foo.ts",
	"@@ -10,3 +10,3 @@",
	' import { Bar } from "./bar.ts"',
	"-const x = old_value",
	"+const x = new_value",
	" export const y = 2",
	"",
].join("\n");

beforeEach(() => {
	initTheme("dark");
});

describe("renderDiffFence", () => {
	it("renders a header titled diff with path, stats and language badge", () => {
		const lines = renderDiffFence(SIMPLE_DIFF, theme, "/repo")!;
		assert.ok(lines);
		const header = stripAnsi(lines[0]);
		assert.match(header, /^diff /);
		assert.match(header, /src\/foo\.ts/);
		assert.match(header, /\+1/);
		assert.match(header, /−1/);
		assert.match(header, /typescript/);
	});

	it("renders markers and line-number gutter per line", () => {
		const lines = renderDiffFence(SIMPLE_DIFF, theme, "/repo")!;
		const body = lines.slice(1).map(stripAnsi);
		assert.ok(
			body.some((l) => l.startsWith("  10 import { Bar }")),
			body.join("\n"),
		);
		assert.ok(body.some((l) => l.startsWith("- 11 const x = old_value")));
		assert.ok(body.some((l) => l.startsWith("+ 11 const x = new_value")));
	});

	it("returns undefined for fence text that is not a diff", () => {
		assert.equal(renderDiffFence("just some prose\nno changes here", theme, "/repo"), undefined);
		assert.equal(renderDiffFence("+++ b/x\n--- a/x\nno hunks", theme, "/repo"), undefined);
	});

	it("collapses long context runs to an ellipsis", () => {
		const context = Array.from({ length: 16 }, (_, i) => ` line ${i + 1}`);
		const diff = [
			"--- a/f.txt",
			"+++ b/f.txt",
			"@@ -1,17 +1,17 @@",
			...context.slice(0, 8),
			"-old",
			"+new",
			...context.slice(8),
			"",
		].join("\n");
		const lines = renderDiffFence(diff, theme, "/repo")!.map(stripAnsi);
		assert.ok(lines.some((l) => l.includes("⋮")));
		// Kept context: 3 before and 3 after the change.
		const kept = lines.filter((l) => /^\s+\d+ line /.test(l));
		assert.equal(kept.length, 6);
	});

	it("renders multiple file sections with their own headers", () => {
		const diff = [
			"diff --git a/a.ts b/a.ts",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,1 +1,1 @@",
			"-x",
			"+y",
			"diff --git a/b.ts b/b.ts",
			"--- a/b.ts",
			"+++ b/b.ts",
			"@@ -1,1 +1,1 @@",
			"-p",
			"+q",
			"",
		].join("\n");
		const lines = renderDiffFence(diff, theme, "/repo")!.map(stripAnsi);
		const headers = lines.filter((l) => l.startsWith("diff "));
		assert.equal(headers.length, 2);
		assert.match(headers[0], /a\.ts/);
		assert.match(headers[1], /b\.ts/);
	});

	it("uses the old path for a deleted file (/dev/null on +++)", () => {
		const diff = ["--- a/gone.ts", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-bye", ""].join("\n");
		const lines = renderDiffFence(diff, theme, "/repo")!.map(stripAnsi);
		assert.match(lines[0], /gone\.ts/);
		assert.match(lines[0], /−1/);
	});
});

describe("withDiffFenceHighlighting", () => {
	it("routes diff fences to the block renderer and other fences to the base", () => {
		const seen: Array<{ code: string; lang?: string }> = [];
		const base = (code: string, lang?: string): string[] => {
			seen.push({ code, lang });
			return ["BASE"];
		};
		const highlight = withDiffFenceHighlighting(base, theme, "/repo");

		const diffLines = highlight(SIMPLE_DIFF, "diff");
		assert.notEqual(diffLines[0], "BASE");
		assert.match(stripAnsi(diffLines[0]), /^diff /);

		assert.deepEqual(highlight("const x = 1", "ts"), ["BASE"]);
		assert.deepEqual(seen, [{ code: "const x = 1", lang: "ts" }]);
	});

	it("falls back to the base when a diff fence is not a parseable diff", () => {
		const base = (): string[] => ["BASE"];
		const highlight = withDiffFenceHighlighting(base, theme, "/repo");
		assert.deepEqual(highlight("not a diff", "diff"), ["BASE"]);
	});

	it("falls back to plain mdCodeBlock coloring when there is no base", () => {
		const highlight = withDiffFenceHighlighting(undefined, theme, "/repo");
		assert.deepEqual(highlight("hello", undefined), [theme.fg("mdCodeBlock", "hello")]);
	});
});
