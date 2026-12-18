/**
 * Tests for plus/src/context/microcompact.ts — compaction-time micro-compact.
 */
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, it } from "vitest";
import type { ProjectedSessionEntry, SessionEntry } from "../../../coding-agent/src/core/session-manager.ts";
import {
	applyCompactionMicroCompact,
	getMicroCompactKeepRecent,
	isMicroCompactableTool,
	MICROCOMPACT_CLEARED_MESSAGE,
	selectToolResultsToClear,
} from "../../src/context/microcompact.ts";

const NOW = 1_700_000_000_000;

function toolResultMessage(id: string, toolName = "bash", overrides: Record<string, unknown> = {}): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName,
		content: [{ type: "text", text: `output of ${id}` }],
		isError: false,
		timestamp: NOW,
		...overrides,
	} as unknown as AgentMessage;
}

function projected(id: string, toolName = "bash", overrides: Record<string, unknown> = {}): ProjectedSessionEntry {
	const message = toolResultMessage(id, toolName, overrides);
	return {
		sourceEntry: {
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(NOW).toISOString(),
			message,
		} as unknown as SessionEntry,
		messages: [message],
	};
}

function cleared(id: string): ProjectedSessionEntry {
	const entry = projected(id);
	const message = {
		...toolResultMessage(id),
		content: [{ type: "text", text: MICROCOMPACT_CLEARED_MESSAGE }],
	} as unknown as AgentMessage;
	return { sourceEntry: entry.sourceEntry, messages: [message] };
}

describe("isMicroCompactableTool", () => {
	it("accepts pi's read-only/output tools, the web tools (CC parity), and mcp__ tools", () => {
		for (const name of [
			"bash",
			"edit",
			"write",
			"read",
			"grep",
			"find",
			"ls",
			"powershell",
			"WebSearch",
			"WebFetch",
			"mcp__docs__search",
		]) {
			assert.equal(isMicroCompactableTool(name), true, name);
		}
		assert.equal(isMicroCompactableTool("ask_user"), false);
		assert.equal(isMicroCompactableTool("EnterPlanMode"), false);
	});
});

describe("getMicroCompactKeepRecent", () => {
	afterEach(() => {
		delete process.env.PI_MICROCOMPACT_KEEP_RECENT;
	});

	it("defaults to 5 and floors at 1", () => {
		assert.equal(getMicroCompactKeepRecent(), 5);
		process.env.PI_MICROCOMPACT_KEEP_RECENT = "2";
		assert.equal(getMicroCompactKeepRecent(), 2);
		process.env.PI_MICROCOMPACT_KEEP_RECENT = "0";
		assert.equal(getMicroCompactKeepRecent(), 5);
		process.env.PI_MICROCOMPACT_KEEP_RECENT = "soon";
		assert.equal(getMicroCompactKeepRecent(), 5);
	});
});

describe("selectToolResultsToClear", () => {
	it("clears old compactable tool results, keeping the newest keepRecent", () => {
		const entries = [projected("t1"), projected("t2"), projected("t3"), projected("t4")];
		const selection = selectToolResultsToClear(entries, 2);
		assert.deepEqual(selection.clearEntryIds, ["t1", "t2"]);
		assert.equal(selection.keptRecent, 2);
	});

	it("clears nothing while the tail holds only keepRecent compactable results", () => {
		const entries = [projected("t1"), projected("t2"), projected("t3")];
		assert.deepEqual(selectToolResultsToClear(entries, 5).clearEntryIds, []);
		assert.deepEqual(selectToolResultsToClear(entries, 2).clearEntryIds, ["t1"]);
	});

	it("clears error results too, but skips non-compactable tools and image content", () => {
		const entries = [
			projected("t1"),
			projected("t2", "ask_user"),
			projected("t3", "bash", { isError: true }),
			projected("t4", "bash", {
				content: [
					{ type: "text", text: "img" },
					{ type: "image", data: "...", mimeType: "image/png" },
				],
			}),
			projected("t5", "mcp__docs__search"),
		];
		// keepRecent=1 keeps only t5, the newest compactable result; the error
		// result t3 has nowhere to go in the summary, so it is cleared as well.
		assert.deepEqual(selectToolResultsToClear(entries, 1).clearEntryIds, ["t1", "t3"]);
	});

	it("treats WebSearch and WebFetch results as compactable", () => {
		const entries = [projected("t1", "WebSearch"), projected("t2", "WebFetch")];
		assert.deepEqual(selectToolResultsToClear(entries, 1).clearEntryIds, ["t1"]);
	});

	it("skips results already carrying the marker (idempotent re-runs)", () => {
		const entries = [cleared("t1"), projected("t2"), projected("t3"), cleared("t4")];
		assert.deepEqual(selectToolResultsToClear(entries, 1).clearEntryIds, ["t2"]);
	});

	it("ignores non-message source entries (compaction, context_edit overlays)", () => {
		const entries: ProjectedSessionEntry[] = [
			{
				sourceEntry: {
					type: "compaction",
					id: "c1",
					parentId: null,
					timestamp: "x",
					summary: "s",
				} as unknown as SessionEntry,
				messages: [],
			},
			projected("t1"),
			projected("t2"),
		];
		assert.deepEqual(selectToolResultsToClear(entries, 1).clearEntryIds, ["t1"]);
	});
});

describe("applyCompactionMicroCompact", () => {
	afterEach(() => {
		delete process.env.PI_MICROCOMPACT_KEEP_RECENT;
	});

	it("appends context_edit overlays with the CC marker for each cleared result", () => {
		process.env.PI_MICROCOMPACT_KEEP_RECENT = "1";
		const entries = [projected("t1"), projected("t2")];
		const edits: { targetId: string; replacement: unknown }[] = [];
		const sessionManager = {
			buildSessionProjection: () => ({ entries }),
			appendContextEdit: (targetId: string, replacement: unknown) => {
				edits.push({ targetId, replacement });
			},
		};
		assert.equal(applyCompactionMicroCompact(sessionManager as never), 1); // keepRecent=1 keeps t2, clears t1
		assert.deepEqual(edits, [
			{ targetId: "t1", replacement: { content: [{ type: "text", text: MICROCOMPACT_CLEARED_MESSAGE }] } },
		]);
	});

	it("is a no-op when the retained tail holds only keepRecent results", () => {
		const entries = [projected("t1")];
		let calls = 0;
		const sessionManager = {
			buildSessionProjection: () => ({ entries }),
			appendContextEdit: () => {
				calls++;
			},
		};
		assert.equal(applyCompactionMicroCompact(sessionManager as never), 0);
		assert.equal(calls, 0);
	});
});
