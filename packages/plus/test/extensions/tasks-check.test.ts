/**
 * Tests for the post-response task check and the task queue in
 * plus/src/extensions/tasks/index.ts: after a completed run's final answer the
 * model reconciles the list in a hidden check turn, the list is refreshed for
 * TUI/desktop subscribers, and a second hidden turn starts the next open task
 * so the run keeps going until nothing open remains.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { ENV_AGENT_DIR } from "../../../coding-agent/src/config.ts";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { PLAN_APPROVED_CHANNEL } from "../../src/extensions/plan/events.ts";
import { nextRunnableTask, registerTasks } from "../../src/extensions/tasks/index.ts";
import * as tasks from "../../src/extensions/tasks/store.ts";

type BoundaryResult = {
	entries: Array<{ type: string; customType?: string; content?: string; display?: boolean }>;
	continue?: boolean;
};

type TurnEndHandler = (
	event: { entries: unknown[]; toolResults: unknown[]; outcome: string },
	ctx: unknown,
) => Promise<BoundaryResult | undefined>;

type AgentEndHandler = (event: unknown, ctx: unknown) => Promise<void>;

type ToolCallHandler = (
	event: { toolName: string },
	ctx: unknown,
) => { block?: boolean; terminate?: boolean; reason?: string } | undefined;

type Message = {
	role: string;
	content: Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string }>;
	stopReason?: string;
	errorMessage?: string;
};

type MessageEndHandler = (event: { message: Message }, ctx: unknown) => { message?: Message } | undefined;

function makeReply(content: Message["content"], extra: Partial<Message> = {}): Message {
	return { role: "assistant", content, stopReason: "stop", ...extra };
}

function captureHandlers(): {
	turnEnd: TurnEndHandler;
	agentEnd: AgentEndHandler;
	planApproved: () => void;
	toolCall: ToolCallHandler;
	messageEnd: MessageEndHandler;
} {
	let turnEnd: TurnEndHandler | undefined;
	let agentEnd: AgentEndHandler | undefined;
	let planApproved: (() => void) | undefined;
	let toolCall: ToolCallHandler | undefined;
	let messageEnd: MessageEndHandler | undefined;
	const pi = {
		registerTool: () => {},
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (event: string, fn: unknown) => {
			if (event === "turn_end") turnEnd = fn as TurnEndHandler;
			if (event === "agent_end") agentEnd = fn as AgentEndHandler;
			if (event === "tool_call") toolCall = fn as ToolCallHandler;
			if (event === "message_end") messageEnd = fn as MessageEndHandler;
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
	if (!turnEnd || !agentEnd || !planApproved || !toolCall || !messageEnd) {
		throw new Error("task handlers were not registered");
	}
	return { turnEnd, agentEnd, planApproved, toolCall, messageEnd };
}

function makeCtx(listId: string, notifications: string[] = []): unknown {
	return {
		sessionManager: { getSessionId: () => listId },
		ui: { notify: (message: string) => notifications.push(message) },
	};
}

function makeTurnEnd(options: { toolResults?: unknown[]; outcome?: string } = {}): {
	entries: unknown[];
	toolResults: unknown[];
	outcome: string;
} {
	return { entries: [], toolResults: options.toolResults ?? [], outcome: options.outcome ?? "completed" };
}

let savedAgentDir: string | undefined;
let dir: string;
let sessionSeq = 0;

beforeAll(async () => {
	savedAgentDir = process.env[ENV_AGENT_DIR];
	dir = await mkdtemp(path.join(tmpdir(), "pi-tasks-check-"));
	process.env[ENV_AGENT_DIR] = dir;
});

afterAll(async () => {
	if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = savedAgentDir;
	await rm(dir, { recursive: true, force: true });
});

describe("post-response task check", () => {
	it("does nothing when there is no task list and no fresh plan approval", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const result = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(result, undefined);
	});

	it("injects a hidden check turn when tasks exist, then starts the task", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		await store.create({ subject: "Write parser", description: "parse input" });

		const result = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.ok(result);
		assert.equal(result.continue, true);
		assert.equal(result.entries.length, 1);
		const entry = result.entries[0];
		assert.equal(entry.type, "custom_message");
		assert.equal(entry.customType, "tasks:check");
		assert.equal(entry.display, false);
		assert.match(entry.content ?? "", /Task check/);
		assert.match(entry.content ?? "", /Write parser/);

		// The check turn ends: the queue starts the same task instead of stopping.
		const second = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.ok(second);
		assert.equal(second.continue, true);
		assert.equal(second.entries[0].customType, "tasks:continue");
		assert.match(second.entries[0].content ?? "", /Continue with the next task: #1 Write parser/);
	});

	it("refreshes subscribers after the check turn ends", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		await store.create({ subject: "One", description: "1" });

		const refreshed: tasks.Task[][] = [];
		store.subscribe((list) => {
			refreshed.push(list);
		});
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		refreshed.length = 0;

		const queued = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(refreshed.length, 1, "the refresh hook must fan the list out");
		assert.equal(refreshed[0].length, 1);
		assert.ok(queued, "the refresh happens before the next task starts");
	});

	it("asks for the plan's task list when a plan was approved without tasks", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		handlers.planApproved();

		const result = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.ok(result);
		assert.match(result.entries[0].content ?? "", /approved plan has no task list/);
	});

	it("does not check on aborted turns", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		await store.create({ subject: "One", description: "1" });

		const result = await handlers.turnEnd(makeTurnEnd({ outcome: "aborted" }), makeCtx(listId));
		assert.equal(result, undefined);
	});

	it("stops the queue once every task is completed", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		const task = await store.create({ subject: "Only", description: "1" });
		await store.update(task.id, { status: "completed" });

		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		const queued = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(queued, undefined);
	});

	it("picks the in-progress task before pending ones and skips blocked tasks", async () => {
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		const blocked = await store.create({ subject: "blocked", description: "1" });
		const current = await store.create({ subject: "current", description: "2" });
		const later = await store.create({ subject: "later", description: "3" });
		await store.update(blocked.id, { addBlockedBy: [later.id] });

		// Blocked tasks are skipped, and an in-progress task comes before pending ones.
		assert.equal(nextRunnableTask(await store.list())?.id, current.id);
		await store.update(current.id, { status: "in_progress" });
		assert.equal(nextRunnableTask(await store.list())?.id, current.id);

		// With the in-progress task done, the unblocked pending task runs; the
		// blocked one only becomes runnable once its blocker is completed.
		await store.update(current.id, { status: "completed" });
		assert.equal(nextRunnableTask(await store.list())?.id, later.id);
		await store.update(later.id, { status: "completed" });
		assert.equal(nextRunnableTask(await store.list())?.id, blocked.id);
	});

	it("keeps going through the list and names the next task each cycle", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		const first = await store.create({ subject: "First", description: "1" });
		await store.create({ subject: "Second", description: "2" });

		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		const startFirst = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.match(startFirst?.entries[0].content ?? "", /#1 First/);

		// The queue turn does the work and marks the task done, then the run checks again.
		await handlers.turnEnd(makeTurnEnd({ toolResults: [{}] }), makeCtx(listId));
		await store.update(first.id, { status: "completed" });
		const check = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(check?.entries[0].customType, "tasks:check");
		const startSecond = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(startSecond?.entries[0].customType, "tasks:continue");
		assert.match(startSecond?.entries[0].content ?? "", /#2 Second/);
	});

	it("pauses instead of looping when the model makes no progress", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		await store.create({ subject: "Stuck", description: "1" });

		const notifications: string[] = [];
		const ctx = makeCtx(listId, notifications);
		let continued = 0;
		// check, queue, check, queue, check, ... with no tool call and no list change.
		for (let i = 0; i < 8 && notifications.length === 0; i++) {
			const result = await handlers.turnEnd(makeTurnEnd(), ctx);
			if (result) continued++;
		}
		assert.equal(continued, 5, "three checks and two queued turns, then the queue pauses");
		assert.match(notifications.at(-1) ?? "", /no progress/);
	});

	it("pauses when every open task is blocked", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		const a = await store.create({ subject: "A", description: "1" });
		const b = await store.create({ subject: "B", description: "2" });
		await store.update(a.id, { addBlockedBy: [b.id] });
		await store.update(b.id, { addBlockedBy: [a.id] });

		const notifications: string[] = [];
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId, notifications));
		const queued = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId, notifications));
		assert.equal(queued, undefined);
		assert.match(notifications.at(-1) ?? "", /blocked/);
	});

	it("refreshes on agent_end when the check turn never ended", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		const store = tasks.TaskStore.forList(listId);
		await store.create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		const refreshed: tasks.Task[][] = [];
		store.subscribe((list) => {
			refreshed.push(list);
		});
		await handlers.agentEnd(undefined, makeCtx(listId));
		assert.equal(refreshed.length, 1);
	});
});

describe("check turn tool guard", () => {
	it("offers a no-op answer a model without empty messages can send", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });

		const result = await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		const prompt = result?.entries[0].content ?? "";
		assert.match(prompt, /empty message/);
		assert.match(prompt, /`ok`/);
		assert.match(prompt, /TaskCreate and TaskUpdate are the only tools this check may call/);
	});

	it("refuses a stub tool call during the check and ends the run after the batch", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		// TaskList and a no-op bash call are what kimi-for-coding substituted for
		// the empty answer; both are refused with terminate so the run settles.
		for (const toolName of ["TaskList", "bash"]) {
			const blocked = handlers.toolCall({ toolName }, undefined);
			assert.ok(blocked);
			assert.equal(blocked.block, true);
			assert.equal(blocked.terminate, true);
			assert.match(blocked.reason ?? "", /TaskCreate and TaskUpdate/);
		}
	});

	it("allows the list mutations the check asks for", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		assert.equal(handlers.toolCall({ toolName: "TaskUpdate" }, undefined), undefined);
		assert.equal(handlers.toolCall({ toolName: "TaskCreate" }, undefined), undefined);
	});

	it("stops allowing list mutations once the check has spent its rounds", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		for (let round = 0; round < 3; round++) {
			await handlers.turnEnd(makeTurnEnd({ toolResults: [{ toolName: "TaskUpdate" }] }), makeCtx(listId));
		}
		assert.equal(handlers.toolCall({ toolName: "TaskCreate" }, undefined), undefined);

		await handlers.turnEnd(makeTurnEnd({ toolResults: [{ toolName: "TaskUpdate" }] }), makeCtx(listId));
		assert.equal(handlers.toolCall({ toolName: "TaskCreate" }, undefined)?.terminate, true);
	});

	it("leaves tool calls alone outside the check", async () => {
		const handlers = captureHandlers();
		assert.equal(handlers.toolCall({ toolName: "bash" }, undefined), undefined);

		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		// The queue turn hands the work out; its tools are the model's business.
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(handlers.toolCall({ toolName: "bash" }, undefined), undefined);
	});
});

describe("check turn reply", () => {
	it("blanks the no-op answer so no trailing ok reaches the transcript", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		const result = handlers.messageEnd({ message: makeReply([{ type: "text", text: "ok" }]) }, undefined);
		assert.ok(result?.message);
		assert.deepEqual(result.message.content, []);
		assert.equal(result.message.stopReason, "stop", "the turn still ends as a final answer");
	});

	it("blanks commentary but keeps the thinking and list calls the check made", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		const result = handlers.messageEnd(
			{
				message: makeReply([
					{ type: "thinking", thinking: "#1 is done" },
					{ type: "text", text: "Marking #1 completed." },
					{ type: "toolCall", id: "call-1", name: "TaskUpdate" },
				]),
			},
			undefined,
		);
		assert.ok(result?.message);
		assert.deepEqual(
			result.message.content.map((block) => block.type),
			["thinking", "toolCall"],
		);
	});

	it("leaves an answer that already has no text alone", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		assert.equal(handlers.messageEnd({ message: makeReply([]) }, undefined), undefined);
		assert.equal(handlers.messageEnd({ message: makeReply([{ type: "text", text: "  " }]) }, undefined), undefined);
	});

	it("keeps the text of an errored answer", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		const failed = makeReply([{ type: "text", text: "rate limited" }], { stopReason: "error" });
		assert.equal(handlers.messageEnd({ message: failed }, undefined), undefined);
		const aborted = makeReply([{ type: "text", text: "partial" }], { stopReason: "aborted" });
		assert.equal(handlers.messageEnd({ message: aborted }, undefined), undefined);
	});

	it("leaves the answer alone outside the check", async () => {
		const handlers = captureHandlers();
		// No hidden turn in flight: the user's own answer keeps its text.
		assert.equal(handlers.messageEnd({ message: makeReply([{ type: "text", text: "ok" }]) }, undefined), undefined);

		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		// The queue turn works a task; whatever it answers is the user's answer.
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));
		assert.equal(handlers.messageEnd({ message: makeReply([{ type: "text", text: "ok" }]) }, undefined), undefined);
	});

	it("leaves a non-assistant message alone", async () => {
		const handlers = captureHandlers();
		const listId = `check-${++sessionSeq}`;
		await tasks.TaskStore.forList(listId).create({ subject: "One", description: "1" });
		await handlers.turnEnd(makeTurnEnd(), makeCtx(listId));

		const user = { role: "user", content: [{ type: "text", text: "ok" }] };
		assert.equal(handlers.messageEnd({ message: user }, undefined), undefined);
	});
});
