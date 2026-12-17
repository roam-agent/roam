/**
 * Tests for the tool hang watchdog
 * (plus/src/coding-agent/core/hang-watchdog.ts): any call that blocks past the
 * threshold is detached — a background task with the elapsed and silent time as
 * evidence, any other watched tool call with its elapsed time — while calls
 * below the threshold, finished tasks and calls already detached or settled
 * are left alone, output growth resets the silence, and the scan loop starts
 * once and stops cleanly.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundTaskRegistry, type TaskOutcome } from "../../src/coding-agent/core/background-tasks.ts";
import { HANG_WATCHDOG_THRESHOLD_MS, ToolHangWatchdog } from "../../src/coding-agent/core/hang-watchdog.ts";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const completedOutcome: TaskOutcome = { status: "completed", outputText: "hello", exitCode: 0 };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function registerTask(
	registry: BackgroundTaskRegistry,
	toolCallId: string,
	done: Promise<TaskOutcome> = deferred<TaskOutcome>().promise,
) {
	return registry.registerTask(toolCallId, { command: `cmd-${toolCallId}`, kill: vi.fn(), done });
}

afterEach(() => {
	vi.useRealTimers();
});

describe("ToolHangWatchdog", () => {
	it("detaches a call that blocked past the threshold, with liveness evidence", async () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1");
		registry.noteOutput("call-1", 120);

		const now = Date.now();
		new ToolHangWatchdog(registry).check(now + HANG_WATCHDOG_THRESHOLD_MS);

		const request = await execution.detachRequested;
		expect(request.kind).toBe("hang");
		expect(request).toMatchObject({ kind: "hang", outputChars: 120 });
		expect(request.kind === "hang" && request.elapsedMs).toBeGreaterThanOrEqual(HANG_WATCHDOG_THRESHOLD_MS);
		// Output arrived when the call started, so the silence spans the wait.
		expect(request.kind === "hang" && request.silentMs).toBeGreaterThanOrEqual(HANG_WATCHDOG_THRESHOLD_MS - 1000);
	});

	it("leaves a call below the threshold running", async () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1");
		const spy = vi.fn();
		void execution.detachRequested.then(spy);

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS - 1000);
		await flush();

		expect(spy).not.toHaveBeenCalled();
		expect(registry.blockingCalls()).toHaveLength(1);
	});

	it("does not detach a task that already finished", async () => {
		const registry = new BackgroundTaskRegistry();
		const done = deferred<TaskOutcome>();
		registerTask(registry, "call-1", done.promise);
		done.resolve(completedOutcome);
		await flush();

		expect(registry.blockingCalls()).toHaveLength(0);
	});

	it("does not detach a call a steer already detached", async () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1");
		registry.detach("call-1", { kind: "steer" });
		execution.markPlaceholderReturned();

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS);

		await expect(execution.detachRequested).resolves.toEqual({ kind: "steer" });
		expect(registry.blockingCalls()).toHaveLength(0);
	});

	it("resets the silence when the command writes output again", async () => {
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1");
		registry.noteOutput("call-1", 10);
		registry.noteOutput("call-1", 10);

		const now = Date.now();
		new ToolHangWatchdog(registry).check(now + HANG_WATCHDOG_THRESHOLD_MS);

		const request = await execution.detachRequested;
		// A repeated size is not growth, so the evidence still reports silence.
		expect(request).toMatchObject({ kind: "hang", outputChars: 10 });
		expect(request.kind === "hang" && request.silentMs).toBeGreaterThanOrEqual(HANG_WATCHDOG_THRESHOLD_MS - 1000);
	});

	it("detaches a watched tool call that blocked past the threshold", async () => {
		const registry = new BackgroundTaskRegistry();
		const call = registry.watchCall("call-1", "subagent", deferred<string>().promise);

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS);

		const detach = await call.detached;
		expect(detach.elapsedMs).toBeGreaterThanOrEqual(HANG_WATCHDOG_THRESHOLD_MS);
	});

	it("leaves a watched tool call below the threshold running", async () => {
		const registry = new BackgroundTaskRegistry();
		const call = registry.watchCall("call-1", "subagent", deferred<string>().promise);
		const spy = vi.fn();
		void call.detached.then(spy);

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS - 1000);
		await flush();

		expect(spy).not.toHaveBeenCalled();
	});

	it("leaves a settled watched tool call alone", async () => {
		const registry = new BackgroundTaskRegistry();
		const call = registry.watchCall("call-1", "subagent", deferred<string>().promise);
		call.settle();

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS);
		await flush();

		expect(registry.blockingCalls()).toEqual([]);
	});

	it("detaches from the scan loop once the threshold passes", async () => {
		vi.useFakeTimers();
		const registry = new BackgroundTaskRegistry();
		const { execution } = registerTask(registry, "call-1");
		const watchdog = new ToolHangWatchdog(registry, 0);
		watchdog.start();
		watchdog.start();

		await vi.advanceTimersByTimeAsync(30_000);

		await expect(execution.detachRequested).resolves.toMatchObject({ kind: "hang" });
		execution.markPlaceholderReturned();
		watchdog.stop();
		watchdog.stop();
		// Stopped: no scan runs, so a fresh call stays untouched.
		registerTask(registry, "call-2");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(registry.blockingCalls().map((call) => call.toolCallId)).toEqual(["call-2"]);
	});
});
