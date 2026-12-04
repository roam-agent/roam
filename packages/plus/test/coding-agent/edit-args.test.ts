/**
 * Tests for roam's edit-argument recovery
 * (plus/src/coding-agent/core/tools/edit-args.ts) and the edit tool override
 * (plus/src/coding-agent/core/tools/edit.ts) that runs it before validation.
 *
 * The shape under test is a call whose file path sits inside the edits, which
 * upstream validation rejects with `path: missing` so the tool never runs and the
 * TUI draws no edit block. Recovery also covers the shapes upstream repairs
 * itself, since the renderers call it directly, without upstream's repair.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../../../coding-agent/src/core/extensions/types.ts";
import { createEditTool, createEditToolDefinition } from "../../src/coding-agent/core/tools/edit.ts";
import { getEditPreviewInput, recoverEditArguments } from "../../src/coding-agent/core/tools/edit-args.ts";

// Edit's execute takes an optional ctx (path resolution falls back to the
// definition's cwd); the ToolDefinition interface requires the argument.
const noCtx = undefined as unknown as ExtensionToolContext;

const wellFormed = { path: "src/a.ts", edits: [{ oldText: "alpha", newText: "ALPHA" }] };

describe("recoverEditArguments", () => {
	it("leaves a well-formed call as the same object", () => {
		expect(recoverEditArguments(wellFormed)).toBe(wellFormed);
	});

	it("hoists a path nested in every edit and drops it from them", () => {
		const input = {
			edits: [
				{ path: "src/a.ts", oldText: "alpha", newText: "ALPHA" },
				{ path: "src/a.ts", oldText: "beta", newText: "BETA" },
			],
		};
		expect(recoverEditArguments(input)).toEqual({
			path: "src/a.ts",
			edits: [
				{ oldText: "alpha", newText: "ALPHA" },
				{ oldText: "beta", newText: "BETA" },
			],
		});
	});

	it("hoists a top-level file_path to path", () => {
		const input = { file_path: "src/a.ts", edits: [{ oldText: "alpha", newText: "ALPHA" }] };
		expect(recoverEditArguments(input)).toEqual({
			path: "src/a.ts",
			edits: [{ oldText: "alpha", newText: "ALPHA" }],
		});
	});

	it("leaves a call whose edits name different files alone", () => {
		const input = {
			edits: [
				{ path: "src/a.ts", oldText: "alpha", newText: "ALPHA" },
				{ path: "src/b.ts", oldText: "beta", newText: "BETA" },
			],
		};
		expect(recoverEditArguments(input)).toBe(input);
	});

	it("repairs a stringified edits list and a single edit object", () => {
		const stringified = { path: "src/a.ts", edits: JSON.stringify([{ oldText: "alpha", newText: "ALPHA" }]) };
		expect(recoverEditArguments(stringified)).toEqual(wellFormed);
		const single = { path: "src/a.ts", edits: { oldText: "alpha", newText: "ALPHA" } };
		expect(recoverEditArguments(single)).toEqual(wellFormed);
	});

	it("repairs the legacy top-level pair", () => {
		const input = { path: "src/a.ts", oldText: "alpha", newText: "ALPHA" };
		expect(recoverEditArguments(input)).toEqual(wellFormed);
	});

	it("leaves input it cannot read alone", () => {
		const notJson = { path: "src/a.ts", edits: "{ oldText: alpha" };
		expect(recoverEditArguments(notJson)).toBe(notJson);
		const noText = { path: "src/a.ts", edits: [{ path: "src/a.ts", newText: "ALPHA" }] };
		expect(recoverEditArguments(noText)).toBe(noText);
		expect(recoverEditArguments("src/a.ts")).toBe("src/a.ts");
		expect(recoverEditArguments(undefined)).toBe(undefined);
	});

	it("never mutates the arguments it recovers from", () => {
		const input = { edits: [{ path: "src/a.ts", oldText: "alpha", newText: "ALPHA" }] };
		recoverEditArguments(input);
		expect(input).toEqual({ edits: [{ path: "src/a.ts", oldText: "alpha", newText: "ALPHA" }] });
	});
});

describe("getEditPreviewInput", () => {
	it("returns the path and pairs of a well-formed call", () => {
		expect(getEditPreviewInput(wellFormed)).toEqual({
			path: "src/a.ts",
			edits: [{ oldText: "alpha", newText: "ALPHA" }],
		});
	});

	it("recovers a path nested in the edits", () => {
		const input = { edits: [{ file_path: "src/a.ts", oldText: "alpha", newText: "ALPHA" }] };
		expect(getEditPreviewInput(input)?.path).toBe("src/a.ts");
	});

	it("returns null when no single file is named", () => {
		expect(getEditPreviewInput({ edits: [{ oldText: "alpha", newText: "ALPHA" }] })).toBeNull();
		expect(
			getEditPreviewInput({
				edits: [
					{ path: "src/a.ts", oldText: "alpha", newText: "ALPHA" },
					{ path: "src/b.ts", oldText: "beta", newText: "BETA" },
				],
			}),
		).toBeNull();
		expect(getEditPreviewInput(undefined)).toBeNull();
	});
});

describe("edit tool override", () => {
	const dir = mkdtempSync(join(tmpdir(), "plus-edit-"));

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("repairs a nested path before validation and applies the edit", async () => {
		const file = join(dir, "notes.txt");
		writeFileSync(file, "alpha\nbeta\n");
		const tool = createEditToolDefinition(dir);

		const prepared = tool.prepareArguments?.({
			edits: [{ path: "notes.txt", oldText: "beta", newText: "BETA" }],
		});
		expect(prepared).toEqual({ path: "notes.txt", edits: [{ oldText: "beta", newText: "BETA" }] });

		const result = await tool.execute("call-1", prepared as never, new AbortController().signal, undefined, noCtx);
		expect(readFileSync(file, "utf-8")).toBe("alpha\nBETA\n");
		expect(result.details?.diff).toContain("+");
	});

	it("keeps upstream's repair and the rest of the definition", () => {
		const tool = createEditToolDefinition(dir);
		expect(tool.name).toBe("edit");
		expect(tool.prepareArguments?.({ path: "notes.txt", edits: { oldText: "alpha", newText: "ALPHA" } })).toEqual({
			path: "notes.txt",
			edits: [{ oldText: "alpha", newText: "ALPHA" }],
		});
	});

	it("repairs the same way on the executable tool", async () => {
		const file = join(dir, "other.txt");
		writeFileSync(file, "alpha\nbeta\n");
		const tool = createEditTool(dir);

		const prepared = tool.prepareArguments?.({
			file_path: "other.txt",
			edits: [{ path: "other.txt", oldText: "alpha", newText: "ALPHA" }],
		});
		expect(prepared).toEqual({ path: "other.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] });

		await tool.execute("call-2", prepared as never, new AbortController().signal);
		expect(readFileSync(file, "utf-8")).toBe("ALPHA\nbeta\n");
	});
});
