/**
 * Tests for BackgroundTaskRegistry
 * (plus/src/coding-agent/core/background-tasks.ts): detachable executions,
 * task ids, watched calls, completion notification gating (placeholder
 * returned, not consumed by a waiter, not disposed), waitForTask, killAll, and
 * the blocking-call view the hang watchdog reads.
 */

import { describe, expect, it, vi } from "vitest";
import {
	BACKGROUND_TASK_FINISHED_CUSTOM_TYPE,
	BACKGROUND_TASK_TOOL_NAME,
	BackgroundTaskRegistry,
	formatTaskCompletionDetails,
	formatTaskCompletionNotification,
	type TaskOutcome,
	WATCHED_CALL_FINISHED_CUSTOM_TYPE,
} from "../../src/coding-agent/core/background-tasks.ts";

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

function registerTask(
	registry: BackgroundTaskRegistry,
	toolCallId: string,
	done: Promise<TaskOutcome>,
	kill: () => void = vi.fn(),
) {
	return registry.registerTask(toolCallId, { command: `cmd-${toolCallId}`, kill, done });
}

describe("BackgroundTaskRegistry executions", () => {
	it("assigns incrementing task ids", () => {
		const registry = new BackgroundTaskRegistry();
		const first = registerTask(registry, "call-1", deferred<TaskOutcome>().promise);
		const second = registerTask(registry, "call-2", deferred<TaskOutcome>().promise);
		expect(first.taskId).toBe(1);
		expect(second.taskId).toBe(2);
		expect(registry.taskIdForToolCall("call-1")).toBe(1);
	});

	it("is detachable until the execution settles", () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1", deferred<TaskOutcome>().promise);
		expect(registry.isDetachable("call-1")).toBe(true);
		execution.settle();
		expect(registry.isDetachable("call-1")).toBe(false);
	});

	it("resolves detachRequested once, idempotently", async () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1", deferred<TaskOutcome>().promise);
		registry.detach("call-1", { kind: "steer" });
		registry.detach("call-1", { kind: "steer" });
		await expect(execution.detachRequested).resolves.toEqual({ kind: "steer" });
	});

	it("detachAll resolves every in-flight execution", async () => {
		const registry = new BackgroundTaskRegistry();
		const first = registerTask(registry, "call-1", deferred<TaskOutcome>().promise);
		const second = registerTask(registry, "call-2", deferred<TaskOutcome>().promise);
		registry.detachAll();
		await Promise.all([first.execution.detachRequested, second.execution.detachRequested]);
	});
});

describe("BackgroundTaskRegistry completion notification", () => {
	it("notifies when the placeholder was returned and the task settles", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<TaskOutcome>();
		const { execution } = registerTask(registry, "call-1", done.promise);
		registry.detach("call-1", { kind: "steer" });
		execution.markPlaceholderReturned();
		execution.settle();
		done.resolve(completedOutcome);
		await flush();
		expect(notifier).toHaveBeenCalledWith({
			customType: BACKGROUND_TASK_FINISHED_CUSTOM_TYPE,
			content: formatTaskCompletionNotification(1, "cmd-call-1", completedOutcome),
			details: formatTaskCompletionDetails(1, "cmd-call-1", completedOutcome),
		});
		// The tool-shaped payload hosts render as a card.
		expect(formatTaskCompletionDetails(1, "cmd-call-1", completedOutcome)).toEqual({
			toolName: BACKGROUND_TASK_TOOL_NAME,
			taskId: 1,
			command: "cmd-call-1",
			status: "completed",
			exitCode: 0,
			output: "hello",
		});
	});

	it("does not notify when the call completed normally (no placeholder)", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<TaskOutcome>();
		const { execution } = registerTask(registry, "call-1", done.promise);
		execution.settle();
		done.resolve(completedOutcome);
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});

	it("does not notify when a task_wait consumed the outcome", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<TaskOutcome>();
		const { execution } = registerTask(registry, "call-1", done.promise);
		registry.detach("call-1", { kind: "steer" });
		execution.markPlaceholderReturned();
		execution.settle();
		const waiting = registry.waitForTask(1, 5000);
		done.resolve(completedOutcome);
		const result = await waiting;
		expect(result.kind).toBe("finished");
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});

	it("does not notify after killAll", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<TaskOutcome>();
		const { execution } = registerTask(registry, "call-1", done.promise);
		registry.detach("call-1", { kind: "steer" });
		execution.markPlaceholderReturned();
		execution.settle();
		registry.killAll();
		done.resolve(completedOutcome);
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});
});

describe("BackgroundTaskRegistry.waitForTask", () => {
	it("returns unknown-task for an unregistered id", async () => {
		const registry = new BackgroundTaskRegistry();
		await expect(registry.waitForTask(99, 100)).resolves.toEqual({ kind: "unknown-task" });
	});

	it("returns a settled outcome immediately", async () => {
		const registry = new BackgroundTaskRegistry();
		const done = deferred<TaskOutcome>();
		registerTask(registry, "call-1", done.promise);
		done.resolve(completedOutcome);
		await flush();
		const result = await registry.waitForTask(1, 100);
		expect(result).toEqual({ kind: "finished", command: "cmd-call-1", outcome: completedOutcome });
	});

	it("blocks until the task finishes", async () => {
		const registry = new BackgroundTaskRegistry();
		const done = deferred<TaskOutcome>();
		registerTask(registry, "call-1", done.promise);
		const waiting = registry.waitForTask(1, 5000);
		done.resolve(completedOutcome);
		const result = await waiting;
		expect(result).toEqual({ kind: "finished", command: "cmd-call-1", outcome: completedOutcome });
	});

	it("returns still-running on timeout and the task keeps running", async () => {
		const registry = new BackgroundTaskRegistry();
		const done = deferred<TaskOutcome>();
		registerTask(registry, "call-1", done.promise);
		const result = await registry.waitForTask(1, 10);
		expect(result).toEqual({ kind: "still-running" });
		// A later wait still gets the outcome.
		done.resolve(completedOutcome);
		const later = await registry.waitForTask(1, 5000);
		expect(later.kind).toBe("finished");
	});
});

describe("BackgroundTaskRegistry.killTask", () => {
	it("kills a running task and delivers no completion", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const kill = vi.fn();
		const done = deferred<TaskOutcome>();
		const { execution } = registerTask(registry, "call-1", done.promise, kill);
		registry.detach("call-1", { kind: "steer" });
		execution.markPlaceholderReturned();
		execution.settle();

		expect(registry.killTask(1)).toEqual({ kind: "killed", command: "cmd-call-1" });
		expect(kill).toHaveBeenCalledTimes(1);
		// The kill's failure outcome is recorded but not announced: the model
		// ended the task on purpose.
		done.resolve({ status: "failed", outputText: "aborted" });
		await flush();
		expect(notifier).not.toHaveBeenCalled();
		await expect(registry.waitForTask(1, 100)).resolves.toEqual({
			kind: "finished",
			command: "cmd-call-1",
			outcome: { status: "failed", outputText: "aborted" },
		});
	});

	it("reports a finished task as already finished", async () => {
		const registry = new BackgroundTaskRegistry();
		const kill = vi.fn();
		const done = deferred<TaskOutcome>();
		registerTask(registry, "call-1", done.promise, kill);
		done.resolve(completedOutcome);
		await flush();

		expect(registry.killTask(1)).toEqual({
			kind: "already-finished",
			command: "cmd-call-1",
			outcome: completedOutcome,
		});
		expect(kill).not.toHaveBeenCalled();
	});

	it("returns unknown-task for an unregistered id", () => {
		const registry = new BackgroundTaskRegistry();
		expect(registry.killTask(99)).toEqual({ kind: "unknown-task" });
	});
});

describe("BackgroundTaskRegistry.killAll", () => {
	it("kills running tasks and leaves finished ones alone", async () => {
		const registry = new BackgroundTaskRegistry();
		const runningKill = vi.fn();
		const finishedKill = vi.fn();
		const runningDone = deferred<TaskOutcome>();
		registerTask(registry, "call-1", runningDone.promise, runningKill);
		const finishedDone = deferred<TaskOutcome>();
		registerTask(registry, "call-2", finishedDone.promise, finishedKill);
		finishedDone.resolve(completedOutcome);
		await flush();
		registry.killAll();
		expect(runningKill).toHaveBeenCalledTimes(1);
		expect(finishedKill).not.toHaveBeenCalled();
	});
});

describe("formatTaskCompletionNotification", () => {
	it("includes the exit code and output for completed tasks", () => {
		expect(formatTaskCompletionNotification(3, "make test", completedOutcome)).toBe(
			'Background task 3 ("make test") finished with exit code 0.\n\nhello',
		);
	});

	it("reports failures without an exit code", () => {
		const outcome: TaskOutcome = { status: "failed", outputText: "killed" };
		expect(formatTaskCompletionNotification(3, "make test", outcome)).toBe(
			'Background task 3 ("make test") failed: killed',
		);
	});
});

describe("BackgroundTaskRegistry watched calls", () => {
	it("reports a call as blocking while it runs", () => {
		const registry = new BackgroundTaskRegistry();
		registry.watchCall("call-1", "subagent", deferred<string>().promise);
		expect(registry.blockingCalls()).toEqual([
			{ kind: "tool", toolCallId: "call-1", toolName: "subagent", startedAt: expect.any(Number) },
		]);
	});

	it("is not steer-detachable: it owns no background task", () => {
		const registry = new BackgroundTaskRegistry();
		registry.watchCall("call-1", "subagent", deferred<string>().promise);
		expect(registry.isDetachable("call-1")).toBe(false);
	});

	it("resolves detached once for the watchdog's detach", async () => {
		const registry = new BackgroundTaskRegistry();
		const call = registry.watchCall("call-1", "subagent", deferred<string>().promise);
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 600_000);
		expect((await call.detached).elapsedMs).toBe(600_000);
		// A second detach is a no-op: the promise settles once.
		registry.detachBlockedCall(blocking, blocking.startedAt + 900_000);
		expect((await call.detached).elapsedMs).toBe(600_000);
	});

	it("stops reporting a call once it settled", () => {
		const registry = new BackgroundTaskRegistry();
		registry.watchCall("call-1", "subagent", deferred<string>().promise).settle();
		expect(registry.blockingCalls()).toEqual([]);
	});

	it("stops reporting a call once it was detached", () => {
		const registry = new BackgroundTaskRegistry();
		registry.watchCall("call-1", "subagent", deferred<string>().promise);
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 600_000);
		expect(registry.blockingCalls()).toEqual([]);
	});

	it("delivers the completion once a detached call returns", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<string>();
		const call = registry.watchCall("call-1", "subagent", done.promise);
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 600_000);
		call.settle();
		done.resolve("sub-agent output");
		await flush();
		expect(notifier).toHaveBeenCalledWith({
			customType: WATCHED_CALL_FINISHED_CUSTOM_TYPE,
			content: "sub-agent output",
		});
	});

	it("delivers nothing for a call that was never detached", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<string>();
		registry.watchCall("call-1", "subagent", done.promise).settle();
		done.resolve("sub-agent output");
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});

	it("delivers nothing after the registry was killed", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const done = deferred<string>();
		const call = registry.watchCall("call-1", "subagent", done.promise);
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 600_000);
		call.settle();
		registry.killAll();
		done.resolve("sub-agent output");
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});
});
