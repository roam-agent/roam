/**
 * Tests for the detachable bash wrapper
 * (plus/src/coding-agent/core/tools/detachable-bash.ts): normal completion
 * passes through unchanged, a registry detach resolves the call early with a
 * placeholder while the command keeps running, late output updates are
 * suppressed after the placeholder, completion is delivered through the
 * registry notifier, and killAll aborts the detached process.
 */

import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../../../coding-agent/src/core/extensions/types.ts";
import type { BashOperations } from "../../../coding-agent/src/core/tools/bash.ts";
import { BackgroundTaskRegistry } from "../../src/coding-agent/core/background-tasks.ts";
import { HANG_WATCHDOG_THRESHOLD_MS, ToolHangWatchdog } from "../../src/coding-agent/core/hang-watchdog.ts";
import { createDetachableBashToolDefinition } from "../../src/coding-agent/core/tools/detachable-bash.ts";

// Bash's execute takes an optional ctx (used only for session env and cwd);
// the ToolDefinition interface requires the argument, so the tests pass a
// typed undefined.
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

interface FakeExecCall {
	command: string;
	signal?: AbortSignal;
	onData: (data: Buffer) => void;
	resolve: (result: { exitCode: number | null }) => void;
	reject: (error: unknown) => void;
}

/** BashOperations whose exec calls are controlled by the test. */
function fakeOperations(): { operations: BashOperations; calls: FakeExecCall[] } {
	const calls: FakeExecCall[] = [];
	const operations: BashOperations = {
		exec: (command, _cwd, opts: Parameters<BashOperations["exec"]>[2]) => {
			const d = deferred<{ exitCode: number | null }>();
			opts.signal?.addEventListener("abort", () => d.reject(new Error("aborted")), { once: true });
			calls.push({ command, signal: opts.signal, onData: opts.onData, resolve: d.resolve, reject: d.reject });
			return d.promise;
		},
	};
	return { operations, calls };
}

const signal = () => new AbortController().signal;

describe("detachable bash", () => {
	it("passes through a normal completion unchanged", async () => {
		const registry = new BackgroundTaskRegistry();
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });

		const running = tool.execute("call-1", { command: "echo hi" }, signal(), undefined, noCtx);
		expect(calls).toHaveLength(1);
		calls[0].onData(Buffer.from("hello\n"));
		calls[0].resolve({ exitCode: 0 });

		const result = await running;
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("hello") });
		expect(result.structuredContent).toMatchObject({ exit_code: 0 });
		// Not detached: the call is no longer detachable once settled.
		expect(registry.isDetachable("call-1")).toBe(false);
	});

	it("resolves early with a placeholder on detach while the command keeps running", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });

		const running = tool.execute("call-1", { command: "sleep 60" }, signal(), undefined, noCtx);
		registry.detach("call-1", { kind: "steer" });

		const placeholder = await running;
		const text = placeholder.content[0].type === "text" ? placeholder.content[0].text : "";
		expect(text).toContain("detached as background task 1");
		expect(text).toContain("task_wait");
		// The placeholder is a decision, not just a notice: answer, then keep or
		// end the command, and resume a job the question interrupted.
		expect(text).toContain("task_kill with task_id 1");
		expect(text).toContain("resume that job");
		expect(placeholder.structuredContent).toBeUndefined();

		// The command still finishes and its output is delivered by the registry.
		calls[0].onData(Buffer.from("done\n"));
		calls[0].resolve({ exitCode: 0 });
		await flush();
		expect(notifier).toHaveBeenCalledTimes(1);
		expect(notifier.mock.calls[0][0].content).toContain("finished with exit code 0");
		expect(notifier.mock.calls[0][0].content).toContain("done");
		expect(notifier.mock.calls[0][0].content).toContain("sleep 60");
	});

	it("resolves with the hang evidence when the watchdog detaches a blocked call", async () => {
		const registry = new BackgroundTaskRegistry();
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });

		const running = tool.execute("call-1", { command: "npx electron scripts/shot.mjs" }, signal(), undefined, noCtx);
		calls[0].onData(Buffer.from("starting electron\n"));
		await flush();

		new ToolHangWatchdog(registry).check(Date.now() + HANG_WATCHDOG_THRESHOLD_MS);

		const placeholder = await running;
		const text = placeholder.content[0].type === "text" ? placeholder.content[0].text : "";
		expect(text).toContain("after 10m without finishing");
		expect(text).toContain("It may be hung");
		expect(text).toContain("18 characters of output, none for 10m");
		expect(text).toContain("ps -Ao pid,etime,time,pcpu,stat,command");
		expect(text).toContain("kill <pid>");
		expect(text).toContain("task_wait with task_id 1");
		expect(text).toContain("task_kill with task_id 1");
	});

	it("suppresses output updates after the placeholder is returned", async () => {
		const registry = new BackgroundTaskRegistry();
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });
		const onUpdate = vi.fn();

		const running = tool.execute("call-1", { command: "make" }, signal(), onUpdate, noCtx);
		calls[0].onData(Buffer.from("early\n"));
		await flush();
		const callsBeforeDetach = onUpdate.mock.calls.length;

		registry.detach("call-1", { kind: "steer" });
		await running;
		calls[0].onData(Buffer.from("late\n"));
		calls[0].resolve({ exitCode: 0 });
		await flush();
		expect(onUpdate.mock.calls.length).toBe(callsBeforeDetach);
	});

	it("keeps the real command running to completion after detach", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		// No operations override: the real local bash backend.
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, {});
		const marker = join(tmpdir(), `pi-detach-verify-${process.pid}-${Date.now()}`);
		try {
			const running = tool.execute(
				"call-1",
				{ command: `sleep 0.5; echo done > ${marker}` },
				signal(),
				undefined,
				noCtx,
			);
			registry.detach("call-1", { kind: "steer" });
			const placeholder = await running;
			expect(placeholder.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("detached as background task"),
			});
			// Detach returned early: the command has not finished yet...
			expect(existsSync(marker)).toBe(false);
			// ...but it keeps running to completion in the background.
			await vi.waitFor(() => expect(notifier).toHaveBeenCalled(), { timeout: 5000 });
			expect(notifier.mock.calls[0][0].content).toContain("finished with exit code 0");
			expect(existsSync(marker)).toBe(true);
		} finally {
			rmSync(marker, { force: true });
		}
	});

	it("keeps the detached command running when the owning run is aborted afterwards", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		// No operations override: the real local bash backend.
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, {});
		const runController = new AbortController();
		const marker = join(tmpdir(), `pi-detach-abort-${process.pid}-${Date.now()}`);
		try {
			const running = tool.execute(
				"call-1",
				{ command: `sleep 0.5; echo done > ${marker}` },
				runController.signal,
				undefined,
				noCtx,
			);
			registry.detach("call-1", { kind: "steer" });
			await running;
			// The run that owned the tool call is aborted while the task runs on
			// (e.g. the user stops the run that is answering their steer).
			runController.abort();
			// The detached task must survive: only killAll/dispose may kill it.
			await vi.waitFor(() => expect(notifier).toHaveBeenCalled(), { timeout: 5000 });
			expect(notifier.mock.calls[0][0].content).toContain("finished with exit code 0");
			expect(existsSync(marker)).toBe(true);
		} finally {
			rmSync(marker, { force: true });
		}
	});

	it("killAll aborts the detached command's signal", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });

		const running = tool.execute("call-1", { command: "sleep 60" }, signal(), undefined, noCtx);
		registry.detach("call-1", { kind: "steer" });
		await running;

		registry.killAll();
		expect(calls[0].signal?.aborted).toBe(true);
		// Disposed: the failure is not delivered.
		await flush();
		expect(notifier).not.toHaveBeenCalled();
	});

	it("killTask aborts the detached command's signal and delivers no completion", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const { operations, calls } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });

		const running = tool.execute("call-1", { command: "sleep 60" }, signal(), undefined, noCtx);
		registry.detach("call-1", { kind: "steer" });
		await running;

		expect(registry.killTask(1)).toEqual({ kind: "killed", command: "sleep 60" });
		expect(calls[0].signal?.aborted).toBe(true);
		await flush();
		// The model ended the task on purpose: its failure is not delivered.
		expect(notifier).not.toHaveBeenCalled();
	});

	it("rejects like upstream when the run aborts before any detach", async () => {
		const registry = new BackgroundTaskRegistry();
		const { operations } = fakeOperations();
		const tool = createDetachableBashToolDefinition(process.cwd(), registry, { operations });
		const controller = new AbortController();

		const running = tool.execute("call-1", { command: "sleep 60" }, controller.signal, undefined, noCtx);
		controller.abort();
		await expect(running).rejects.toThrow("Command aborted");
		// The failure outcome is recorded for waiters, but no notification fires.
		expect(registry.isDetachable("call-1")).toBe(false);
	});
});
