/**
 * Tests for the task_wait tool (plus/src/coding-agent/core/tools/task-wait.ts):
 * returns a finished task's output immediately, blocks until a running task
 * finishes, reports still-running on timeout (task keeps running), throws for
 * unknown task ids, resolves early with a placeholder when a steer detaches
 * the wait itself, and honors run aborts.
 */

import { describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../../../coding-agent/src/core/extensions/types.ts";
import {
	BackgroundTaskRegistry,
	formatTaskCompletionNotification,
	type TaskOutcome,
} from "../../src/coding-agent/core/background-tasks.ts";
import { createTaskWaitToolDefinition } from "../../src/coding-agent/core/tools/task-wait.ts";

// task_wait ignores ctx; the ToolDefinition interface requires the argument,
// so the tests pass a typed undefined.
const noCtx = undefined as unknown as ExtensionToolContext;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const completedOutcome: TaskOutcome = { status: "completed", outputText: "hello", exitCode: 0 };

function registerRunningTask(registry: BackgroundTaskRegistry, toolCallId = "call-1") {
	const done = deferred<TaskOutcome>();
	registry.registerTask(toolCallId, { command: "make test", kill: vi.fn(), done: done.promise });
	return done;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const block = result.content[0];
	return block?.type === "text" ? (block.text ?? "") : "";
}

describe("task_wait", () => {
	it("returns a finished task's output immediately", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		const done = registerRunningTask(registry);
		done.resolve(completedOutcome);
		await flush();

		const result = await tool.execute("wait-1", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		expect(firstText(result)).toBe(formatTaskCompletionNotification(1, "make test", completedOutcome));
		expect(result.details).toMatchObject({ taskId: 1, status: "finished", exitCode: 0 });
	});

	it("blocks until the task finishes", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		const done = registerRunningTask(registry);

		const waiting = tool.execute("wait-1", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		done.resolve(completedOutcome);
		const result = await waiting;
		expect(result.details).toMatchObject({ status: "finished" });
	});

	it("reports still-running on timeout and the task keeps running", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		const done = registerRunningTask(registry);

		const result = await tool.execute(
			"wait-1",
			{ task_id: 1, timeout: 0.05 },
			new AbortController().signal,
			undefined,
			noCtx,
		);
		expect(firstText(result)).toContain("still running");
		expect(result.details).toMatchObject({ taskId: 1, status: "still-running" });

		// A later wait still gets the outcome.
		done.resolve(completedOutcome);
		const later = await tool.execute("wait-2", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		expect(later.details).toMatchObject({ status: "finished" });
	});

	it("throws for an unknown task id", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		await expect(
			tool.execute("wait-1", { task_id: 7 }, new AbortController().signal, undefined, noCtx),
		).rejects.toThrow("Unknown background task 7");
	});

	it("resolves early with a placeholder when a steer detaches the wait", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		registerRunningTask(registry);

		const waiting = tool.execute("wait-1", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		registry.detach("wait-1", { kind: "steer" });
		const result = await waiting;
		expect(firstText(result)).toContain("Wait interrupted");
		expect(result.details).toMatchObject({ taskId: 1, status: "still-running" });
	});

	it("rejects when the run aborts during the wait", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		registerRunningTask(registry);
		const controller = new AbortController();

		const waiting = tool.execute("wait-1", { task_id: 1 }, controller.signal, undefined, noCtx);
		controller.abort();
		await expect(waiting).rejects.toThrow("aborted");
	});

	it("rejects an invalid timeout", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskWaitToolDefinition(registry);
		await expect(
			tool.execute("wait-1", { task_id: 1, timeout: -1 }, new AbortController().signal, undefined, noCtx),
		).rejects.toThrow("Invalid timeout");
	});
});
