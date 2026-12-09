/**
 * Tests for plus/src/extensions/text-comment — the text_comment tool
 * registration, anchor resolution, and the block layout at wide and narrow
 * terminal widths.
 */

import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { registerTextComment } from "../../src/extensions/text-comment/index.ts";
import { layoutBlock, plainText } from "../../src/extensions/text-comment/layout.ts";
import type { TextCommentDetails } from "../../src/extensions/text-comment/types.ts";

interface FakeTool {
	name: string;
	promptSnippet?: string;
	renderShell?: string;
	execute: (
		toolCallId: string,
		params: any,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: { cwd: string },
	) => Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;
	renderCall?: (args: any, theme: any, context: any, lastToolCall?: string) => unknown;
	renderResult?: (result: any, options: any, theme: any, context: any, lastToolCall?: string) => unknown;
}

const PASSAGE =
	"7.2 Aggregate liability. Each party's aggregate liability arising out of this Agreement is limited to the fees paid in the twelve (12) months preceding the event giving rise to the claim. This limitation survives any termination of this Agreement.";

const PARAMS = {
	title: "Clause 7.2 — Liability cap",
	source: "vendor-msa.pdf · p.4",
	format: "prose",
	text: PASSAGE,
	comments: [
		{
			anchor: "aggregate liability",
			kind: "term",
			summary: "One bucket, not per-claim",
			body: "Both parties share one cap.",
		},
		{
			anchor: "twelve (12) months preceding the event giving rise to the claim",
			kind: "risk",
			summary: "The look-back runs from the breach",
		},
		{ anchor: "survives any termination of this Agreement", kind: "note", summary: "The cap outlives the contract" },
	],
} as const;

function captureTool(): FakeTool {
	const tools = new Map<string, FakeTool>();
	const pi = {
		registerTool: (tool: FakeTool) => tools.set(tool.name, tool),
		on: () => {},
	};
	registerTextComment(pi as unknown as ExtensionAPI);
	const tool = tools.get("text_comment");
	if (!tool) throw new Error("text_comment was not registered");
	return tool;
}

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;

async function buildDetails(params: unknown = PARAMS): Promise<TextCommentDetails> {
	const tool = captureTool();
	const result = await tool.execute("id", params, undefined, undefined, { cwd: "/tmp" });
	return result.details as TextCommentDetails;
}

describe("text_comment tool", () => {
	it("registers the tool with prompt exposure and a self shell", () => {
		const tool = captureTool();
		expect(tool.name).toBe("text_comment");
		expect(tool.promptSnippet).toContain("text_comment");
		expect(tool.renderShell).toBe("self");
	});

	it("places anchors in reading order with their details", async () => {
		const details = await buildDetails();
		assert.equal(details.placed.length, 3);
		assert.deepEqual(
			details.placed.map((p) => p.num),
			[1, 2, 3],
		);
		assert.equal(details.placed[0]!.kind, "term");
		assert.equal(details.placed[0]!.overlapsWith, undefined);
		assert.ok(details.placed[1]!.from > details.placed[0]!.to);
		assert.equal(details.placed[2]!.anchor, "survives any termination of this Agreement");
		assert.equal(details.unplaced.length, 0);
		assert.equal(details.title, "Clause 7.2 — Liability cap");
		assert.equal(details.format, "prose");
	});

	it("ignores whitespace around anchors and reports missing ones", async () => {
		const details = await buildDetails({
			text: "alpha beta gamma",
			comments: [
				{ anchor: "  beta  ", kind: "note", summary: "middle" },
				{ anchor: "delta", kind: "note", summary: "missing" },
			],
		});
		assert.equal(details.placed.length, 1);
		assert.equal(details.placed[0]!.from, 6);
		assert.equal(details.placed[0]!.to, 10);
		assert.equal(details.unplaced.length, 1);
		assert.match(details.unplaced[0]!.reason, /does not occur/);
	});

	it("uses occurrence to pick a repeated anchor", async () => {
		const details = await buildDetails({
			text: "cap and cap",
			comments: [{ anchor: "cap", occurrence: 2, kind: "term", summary: "second" }],
		});
		assert.equal(details.placed[0]!.from, 8);
		assert.equal(details.placed[0]!.matches, 2);
		assert.equal(details.placed[0]!.occurrence, 2);
	});

	it("reports an occurrence beyond the number of matches", async () => {
		const details = await buildDetails({
			text: "cap and cap",
			comments: [
				{ anchor: "cap", occurrence: 3, kind: "term", summary: "nope" },
				{ anchor: "and", kind: "note", summary: "ok" },
			],
		});
		assert.equal(details.placed.length, 1);
		assert.match(details.unplaced[0]!.reason, /occurs 2 time\(s\); occurrence 3 requested/);
	});

	it("throws when no anchor can be placed", async () => {
		const tool = captureTool();
		await expect(
			tool.execute(
				"id",
				{ text: "alpha", comments: [{ anchor: "zeta", kind: "note", summary: "x" }] },
				undefined,
				undefined,
				{ cwd: "/tmp" },
			),
		).rejects.toThrow(/No comment anchor matched text/);
	});

	it("returns a summary that does not repeat the passage", async () => {
		const tool = captureTool();
		const result = await tool.execute("id", PARAMS, undefined, undefined, { cwd: "/tmp" });
		const text = result.content[0]!.text;
		assert.match(text, /3 comment\(s\) placed on/);
		assert.ok(!text.includes("This limitation survives"));
		assert.ok(text.includes("¹ term: One bucket, not per-claim"));
	});
});

describe("text_comment block layout", () => {
	it("renders a gutter block of exactly the requested width", async () => {
		const details = await buildDetails();
		const lines = plainText(layoutBlock(details, { cols: 120, expanded: false })).split("\n");
		for (const line of lines) assert.equal([...line].length, 120, line);
		assert.match(lines[0]!, /^╭─ text_comment Clause 7\.2/);
		assert.match(lines[0]!, /vendor-msa\.pdf · p\.4 ─╮$/);
		assert.equal(lines.at(-1), `╰${"─".repeat(118)}╯`);
		// Marker and its summary share a row: the note sits beside the span it explains.
		const markerRow = lines.find((line) => line.includes("aggregate liability¹"));
		assert.ok(markerRow, "marker follows the anchored span");
		assert.ok(markerRow!.includes("One bucket, not per-claim"));
		assert.ok(markerRow!.includes("TERM"));
	});

	it("stacks the notes below the passage on a narrow terminal", async () => {
		const details = await buildDetails();
		const lines = plainText(layoutBlock(details, { cols: 80, expanded: false })).split("\n");
		for (const line of lines) assert.equal([...line].length, 80, line);
		const notesAt = lines.findIndex((line) => line.includes("├─ notes"));
		const passageAt = lines.findIndex((line) => line.includes("aggregate liability¹"));
		assert.ok(notesAt > passageAt, "notes follow the passage");
		assert.ok(lines.some((line) => line.includes("risk") || line.includes("RISK")));
	});

	it("adds quoted anchors and bodies when expanded", async () => {
		const details = await buildDetails();
		const collapsed = plainText(layoutBlock(details, { cols: 120, expanded: false }));
		const expanded = plainText(layoutBlock(details, { cols: 120, expanded: true })).split("\n");
		assert.ok(!collapsed.includes("Both parties share one cap."));
		assert.ok(expanded.some((line) => line.includes("Both parties share one cap.")));
		assert.ok(expanded.some((line) => line.includes('"aggregate liability"')));
		for (const line of expanded) assert.equal([...line].length, 120, line);
	});

	it("keeps column alignment for a passage of wide characters", async () => {
		const details = await buildDetails({
			title: "第七条",
			source: "合同.pdf · 第 4 页",
			format: "prose",
			text: "第七条 责任限制。任何一方在本协议项下的累计赔偿责任，以索赔事件发生前十二个月内支付的费用总额为限。",
			comments: [{ anchor: "累计赔偿责任", kind: "term", summary: "统一上限" }],
		});
		const lines = plainText(layoutBlock(details, { cols: 80, expanded: false })).split("\n");
		for (const line of lines) assert.equal(visibleWidth(line), 80, line);
		assert.ok(lines.some((line) => line.includes("累计赔偿责任¹")));
	});

	it("keeps the passage intact when a comment cannot be placed", async () => {
		const details = await buildDetails({
			text: "alpha beta",
			comments: [
				{ anchor: "beta", kind: "term", summary: "ok" },
				{ anchor: "gamma", kind: "risk", summary: "missing" },
			],
		});
		const lines = plainText(layoutBlock(details, { cols: 100, expanded: false }));
		assert.ok(lines.includes("not shown"));
		assert.ok(lines.includes("gamma"));
	});

	it("renders through the registered tool renderers", async () => {
		const tool = captureTool();
		const details = await buildDetails();
		const result = { content: [{ type: "text", text: "x" }], details } as any;
		const collapsed = tool.renderResult!(result, { expanded: false }, theme, {}, "text_comment") as {
			render: (width: number) => string[];
		};
		const rows = collapsed.render(120);
		assert.equal(rows.length > 4, true);
		assert.ok(rows[0]!.includes("text_comment"));
		const expanded = tool.renderResult!(result, { expanded: true }, theme, {}, "text_comment") as {
			render: (width: number) => string[];
		};
		assert.ok(expanded.render(120).length > rows.length);
		assert.ok(tool.renderCall!(PARAMS, theme, {}, "text_comment"));
	});
});
