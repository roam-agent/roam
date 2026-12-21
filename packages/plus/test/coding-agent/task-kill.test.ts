/**
 * Tests for the task_kill tool (plus/src/coding-agent/core/tools/task-kill.ts):
 * ends a running task, reports an already-finished task without killing it
 * again, and throws for unknown task ids. The steer placeholder offers this
 * call so ending a detached command is the model's decision (see
 * tools/detachable-bash.ts).
 */

import { describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../../../coding-agent/src/core/extensions/types.ts";
import { BackgroundTaskRegistry, type TaskOutcome } from "../../src/coding-agent/core/background-tasks.ts";
import { createTaskKillToolDefinition } from "../../src/coding-agent/core/tools/task-kill.ts";

// task_kill ignores ctx; the ToolDefinition interface requires the argument,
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
	const kill = vi.fn();
	registry.registerTask(toolCallId, { command: "make test", kill, done: done.promise });
	return { done, kill };
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const block = result.content[0];
	return block?.type === "text" ? (block.text ?? "") : "";
}

describe("task_kill", () => {
	it("kills a running task and reports it", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskKillToolDefinition(registry);
		const { kill } = registerRunningTask(registry);

		const result = await tool.execute("kill-1", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		expect(firstText(result)).toContain('Background task 1 ("make test") was killed');
		expect(firstText(result)).toContain("will not be delivered");
		expect(result.details).toMatchObject({ taskId: 1, status: "killed" });
		expect(kill).toHaveBeenCalledTimes(1);
	});

	it("reports an already-finished task without killing it", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskKillToolDefinition(registry);
		const { done, kill } = registerRunningTask(registry);
		done.resolve(completedOutcome);
		await flush();

		const result = await tool.execute("kill-1", { task_id: 1 }, new AbortController().signal, undefined, noCtx);
		expect(firstText(result)).toContain("had already finished (completed); nothing to kill");
		expect(result.details).toMatchObject({ taskId: 1, status: "already-finished", exitCode: 0 });
		expect(kill).not.toHaveBeenCalled();
	});

	it("throws for an unknown task id", async () => {
		const registry = new BackgroundTaskRegistry();
		const tool = createTaskKillToolDefinition(registry);
		await expect(
			tool.execute("kill-1", { task_id: 7 }, new AbortController().signal, undefined, noCtx),
		).rejects.toThrow("Unknown background task 7");
	});
});
