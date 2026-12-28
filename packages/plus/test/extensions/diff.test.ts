/**
 * Tests for plus/src/extensions/diff — the `diff` tool registration, the
 * unified diff computation, size limits, and the identical-text case.
 */

import assert from "node:assert/strict";
import { Text } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { initTheme, theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
import { registerDiff } from "../../src/extensions/diff/index.ts";
import { type DiffDetails, MAX_TEXT_CHARS } from "../../src/extensions/diff/types.ts";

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
	) => Promise<{ content: { type: "text"; text: string }[]; details?: unknown }>;
	renderCall?: (args: any, theme: any, context: any) => unknown;
	renderResult?: (result: any, options: any, theme: any, context: any) => unknown;
}

function captureTool(): FakeTool {
	const tools = new Map<string, FakeTool>();
	const pi = {
		registerTool: (tool: FakeTool) => tools.set(tool.name, tool),
		on: () => {},
	};
	registerDiff(pi as unknown as ExtensionAPI);
	const tool = tools.get("diff");
	if (!tool) throw new Error("diff was not registered");
	return tool;
}

const callTheme = { fg: (_c: string, s: string) => s } as any;
initTheme("dark");

const OLD = "line one\nline two\nline three\n";
const NEW = "line one\nline 2 changed\nline three\n";

async function executeDiff(params: unknown): Promise<{ content: { type: "text"; text: string }[]; details?: unknown }> {
	const tool = captureTool();
	return tool.execute("id", params, undefined, undefined, { cwd: "/tmp" });
}

describe("diff tool", () => {
	it("registers the tool with prompt exposure and a self shell", () => {
		const tool = captureTool();
		expect(tool.name).toBe("diff");
		expect(tool.promptSnippet).toContain("diff({ title?, path?, oldText, newText })");
		expect(tool.renderShell).toBe("self");
	});

	it("computes a unified diff with stats and passes title/path through", async () => {
		const result = await executeDiff({ title: "Cell 3 rewrite", path: "notebook.py", oldText: OLD, newText: NEW });
		const details = result.details as DiffDetails;
		assert.equal(details.title, "Cell 3 rewrite");
		assert.equal(details.path, "notebook.py");
		assert.equal(details.added, 1);
		assert.equal(details.removed, 1);
		assert.match(details.text, /^--- notebook\.py\n\+\+\+ notebook\.py\n@@ -\d+,\d+ \+\d+,\d+ @@\n/);
		assert.ok(details.text.includes("-line two"));
		assert.ok(details.text.includes("+line 2 changed"));
		assert.match(result.content[0]!.text, /\+1 −1/);
	});

	it("falls back to before/after headers when no path is given", async () => {
		const result = await executeDiff({ oldText: OLD, newText: NEW });
		const details = result.details as DiffDetails;
		assert.equal(details.title, undefined);
		assert.equal(details.path, undefined);
		assert.ok(details.text.startsWith("--- before\n+++ after\n"));
	});

	it("reports identical texts without a details payload", async () => {
		const result = await executeDiff({ oldText: OLD, newText: OLD });
		assert.equal(result.details, undefined);
		assert.match(result.content[0]!.text, /identical/i);
	});

	it("renders an empty oldText as a whole-file addition", async () => {
		const result = await executeDiff({ path: "new.txt", oldText: "", newText: "fresh\n" });
		const details = result.details as DiffDetails;
		assert.equal(details.added, 1);
		assert.equal(details.removed, 0);
		assert.ok(details.text.includes("+fresh"));
	});

	it("rejects inputs over the character cap", async () => {
		const big = "x".repeat(MAX_TEXT_CHARS + 1);
		await assert.rejects(executeDiff({ oldText: big, newText: "small" }), /limit is 20000/);
	});

	it("trims whitespace from title and path", async () => {
		const result = await executeDiff({ title: "  compare  ", path: "  a.py  ", oldText: OLD, newText: NEW });
		const details = result.details as DiffDetails;
		assert.equal(details.title, "compare");
		assert.equal(details.path, "a.py");
	});

	it("renderCall shows the tool name with title and path", () => {
		const tool = captureTool();
		const rendered = tool.renderCall?.({ title: "t", path: "a.py" }, callTheme, { cwd: "/tmp" });
		assert.ok(rendered instanceof Text);
	});

	it("renderResult renders details as a Text block and falls back without details", () => {
		const tool = captureTool();
		const withDetails = tool.renderResult?.(
			{ content: [], details: { text: "--- a\n+++ a\n@@ -1 +1 @@\n-x\n+y" } },
			{},
			theme,
			{ cwd: "/tmp" },
		);
		assert.ok(withDetails instanceof Text);
		const withoutDetails = tool.renderResult?.({ content: [{ type: "text", text: "identical" }] }, {}, theme, {
			cwd: "/tmp",
		});
		assert.ok(withoutDetails instanceof Text);
	});
});
