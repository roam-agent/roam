/**
 * Tests for the mid-run task status reminder in
 * plus/src/extensions/tasks/index.ts: the post-response check only runs at a
 * final answer, so a long working turn used to hold one task in_progress from
 * its first tool call to its last. Every few tool rounds that touch no task,
 * a short hidden message now carries the current list back into the turn.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { ENV_AGENT_DIR } from "../../../coding-agent/src/config.ts";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { PLAN_APPROVED_CHANNEL } from "../../src/extensions/plan/events.ts";
import { registerTasks } from "../../src/extensions/tasks/index.ts";
import * as tasks from "../../src/extensions/tasks/store.ts";

type BoundaryResult = {
	entries: Array<{ type: string; customType?: string; content?: string; display?: boolean }>;
	continue?: boolean;
};

type TurnEndHandler = (
	event: { entries: unknown[]; toolResults: unknown[]; outcome: string },
	ctx: unknown,
) => Promise<BoundaryResult | undefined>;

function captureHandlers(): { turnEnd: TurnEndHandler; planApproved: () => void } {
	let turnEnd: TurnEndHandler | undefined;
	let planApproved: (() => void) | undefined;
	const pi = {
		registerTool: () => {},
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (event: string, fn: unknown) => {
			if (event === "turn_end") turnEnd = fn as TurnEndHandler;
		},
		events: {
			on: (channel: string, fn: () => void) => {
				if (channel === PLAN_APPROVED_CHANNEL) planApproved = fn;
				return () => {};
			},
			emit: () => {},
		},
	};
	registerTasks(pi as unknown as ExtensionAPI);
	if (!turnEnd || !planApproved) throw new Error("task handlers were not registered");
	return { turnEnd, planApproved };
}

function makeCtx(listId: string): unknown {
	return {
		sessionManager: { getSessionId: () => listId },
		ui: { notify: () => {} },
	};
}

function makeTurnEnd(toolResults: unknown[] = []): {
	entries: unknown[];
	toolResults: unknown[];
	outcome: string;
} {
	return { entries: [], toolResults, outcome: "completed" };
}

/** One non-task tool round (e.g. a read or bash call). */
const WORK_ROUND = [{ toolName: "read" }];

let savedAgentDir: string | undefined;
let dir: string;
let sessionSeq = 0;

beforeAll(async () => {
	savedAgentDir = process.env[ENV_AGENT_DIR];
	dir = await mkdtemp(path.join(tmpdir(), "pi-tasks-status-"));
	process.env[ENV_AGENT_DIR] = dir;
});

afterAll(async () => {
	if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = savedAgentDir;
	await rm(dir, { recursive: true, force: true });
});

async function seedList(listId: string): Promise<{ current: tasks.Task; later: tasks.Task }> {
	const store = tasks.TaskStore.forList(listId);
	const current = await store.create({ subject: "Study prototype", description: "read the files" });
	await store.update(current.id, { status: "in_progress" });
	const later = await store.create({ subject: "Rebuild layout", description: "apply the changes" });
	return { current, later };
}

describe("mid-run task status reminder", () => {
	it("stays quiet for the first rounds of a working turn", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		await seedList(listId);

		// Check + queue turn first, then two tool rounds: still under the threshold.
		await turnEnd(makeTurnEnd(), makeCtx(listId));
		await turnEnd(makeTurnEnd(), makeCtx(listId));
		for (let i = 0; i < 2; i++) {
			assert.equal(await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId)), undefined);
		}
	});

	it("rides a hidden reminder on the round after the threshold is reached", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		await seedList(listId);

		await turnEnd(makeTurnEnd(), makeCtx(listId));
		await turnEnd(makeTurnEnd(), makeCtx(listId));
		let reminder: BoundaryResult | undefined;
		for (let i = 0; i < 3; i++) {
			reminder = await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId));
		}
		assert.ok(reminder, "a tool round must not end the turn but must carry the reminder");
		assert.equal(reminder.continue, undefined, "the working round continues by itself");
		assert.equal(reminder.entries.length, 1);
		const entry = reminder.entries[0];
		assert.equal(entry.type, "custom_message");
		assert.equal(entry.customType, "tasks:status");
		assert.equal(entry.display, false);
		assert.match(entry.content ?? "", /3 tool rounds since the last task update/);
		assert.match(entry.content ?? "", /#1 \[in_progress\] Study prototype/);
		assert.match(entry.content ?? "", /#2 \[pending\] Rebuild layout/);
		assert.match(entry.content ?? "", /mark it completed now/);
	});

	it("starts counting again after a reminder, and a task call resets the count", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		const { current } = await seedList(listId);

		await turnEnd(makeTurnEnd(), makeCtx(listId));
		await turnEnd(makeTurnEnd(), makeCtx(listId));
		for (let i = 0; i < 2; i++) await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId));
		const store = tasks.TaskStore.forList(listId);
		await store.update(current.id, { status: "completed" });
		// The TaskUpdate round resets the counter, so the next two are quiet again.
		assert.equal(await turnEnd(makeTurnEnd([{ toolName: "TaskUpdate" }]), makeCtx(listId)), undefined);
		for (let i = 0; i < 2; i++) {
			assert.equal(await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId)), undefined);
		}
		const third = await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId));
		assert.equal(third?.entries[0].customType, "tasks:status");
		assert.match(third?.entries[0].content ?? "", /#2 \[pending\] Rebuild layout/);
	});

	it("does not remind once every task is completed", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		const only = await store.create({ subject: "Only", description: "1" });
		await store.update(only.id, { status: "completed" });

		for (let i = 0; i < 6; i++) {
			assert.equal(await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId)), undefined);
		}
	});

	it("does not remind inside the hidden check turn", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		await seedList(listId);

		await turnEnd(makeTurnEnd(), makeCtx(listId)); // starts the check turn
		for (let i = 0; i < 5; i++) {
			assert.equal(
				await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId)),
				undefined,
				"the check turn is already working the list",
			);
		}
	});

	it("resets the count when the run is interrupted", async () => {
		const { turnEnd } = captureHandlers();
		const listId = `status-${++sessionSeq}`;
		await seedList(listId);

		await turnEnd(makeTurnEnd(), makeCtx(listId));
		await turnEnd(makeTurnEnd(), makeCtx(listId));
		for (let i = 0; i < 2; i++) await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId));
		await turnEnd({ entries: [], toolResults: [], outcome: "aborted" }, makeCtx(listId));
		for (let i = 0; i < 2; i++) {
			assert.equal(await turnEnd(makeTurnEnd(WORK_ROUND), makeCtx(listId)), undefined);
		}
	});
});
