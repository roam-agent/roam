/**
 * task_wait tool (roam).
 *
 * Blocks until a detached background task (see background-tasks.ts) finishes
 * and returns its real output. This is how the model honors a steering
 * message that depends on a detached command's result: the bash placeholder
 * points here, and waiting becomes the model's informed choice instead of
 * the harness blocking every steer behind the task.
 *
 * The wait itself is detachable: a further steer during task_wait resolves
 * the call early with a "still running" placeholder (steers never block),
 * leaving the underlying task untouched.
 */

import { Type } from "typebox";
import { defineTool } from "../../../../../coding-agent/src/core/extensions/types.ts";
import { type BackgroundTaskRegistry, formatTaskCompletionNotification } from "../background-tasks.ts";

const DEFAULT_WAIT_TIMEOUT_SECONDS = 120;
const MAX_WAIT_TIMEOUT_SECONDS = 600;

const taskWaitSchema = Type.Object({
	task_id: Type.Number({ description: "Task id returned by a detached bash call" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Max seconds to wait (default ${DEFAULT_WAIT_TIMEOUT_SECONDS}, max ${MAX_WAIT_TIMEOUT_SECONDS})`,
		}),
	),
});

interface TaskWaitDetails {
	taskId: number;
	status: "finished" | "still-running";
	exitCode?: number;
}

function resolveWaitTimeoutMs(timeout: number | undefined): number {
	if (timeout === undefined) {
		return DEFAULT_WAIT_TIMEOUT_SECONDS * 1000;
	}
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	return Math.min(timeout, MAX_WAIT_TIMEOUT_SECONDS) * 1000;
}

export function createTaskWaitToolDefinition(registry: BackgroundTaskRegistry) {
	return defineTool({
		name: "task_wait",
		label: "task wait",
		description: `Wait for a detached background bash task to finish and return its output. Use when the next step depends on the task's result. Waits up to ${DEFAULT_WAIT_TIMEOUT_SECONDS}s by default (max ${MAX_WAIT_TIMEOUT_SECONDS}s); on timeout the task keeps running and its output is delivered automatically on completion.`,
		promptSnippet: "wait for a detached background task to finish and get its output",
		parameters: taskWaitSchema,
		async execute(toolCallId, { task_id, timeout }, signal) {
			const timeoutMs = resolveWaitTimeoutMs(timeout);
			const execution = registry.registerExecution(toolCallId);

			let onAbort: (() => void) | undefined;
			const aborted = new Promise<never>((_, reject) => {
				if (signal) {
					onAbort = () => reject(new Error("aborted"));
					if (signal.aborted) {
						onAbort();
					} else {
						signal.addEventListener("abort", onAbort, { once: true });
					}
				}
			});
			// The abort promise may reject after the race settled elsewhere.
			aborted.catch(() => {});

			try {
				const winner = await Promise.race([
					registry.waitForTask(task_id, timeoutMs).then((result) => ({ kind: "result" as const, result })),
					execution.detachRequested.then(() => ({ kind: "detached" as const })),
					aborted,
				]);
				if (winner.kind === "detached") {
					return {
						content: [
							{
								type: "text" as const,
								text: `Wait interrupted by a new user message; background task ${task_id} is still running. Answer the message, then decide whether to keep working with it (task_wait) or end it (task_kill); its output is otherwise delivered automatically when it finishes.`,
							},
						],
						details: { taskId: task_id, status: "still-running" } as TaskWaitDetails,
					};
				}
				const result = winner.result;
				switch (result.kind) {
					case "unknown-task":
						throw new Error(`Unknown background task ${task_id}.`);
					case "still-running":
						return {
							content: [
								{
									type: "text" as const,
									text: `Background task ${task_id} is still running after waiting ${Math.round(timeoutMs / 1000)}s. Its output will be delivered automatically when it finishes; call task_wait again to keep waiting.`,
								},
							],
							details: { taskId: task_id, status: "still-running" } as TaskWaitDetails,
						};
					case "finished": {
						return {
							content: [
								{
									type: "text" as const,
									text: formatTaskCompletionNotification(task_id, result.command, result.outcome),
								},
							],
							details: {
								taskId: task_id,
								status: "finished",
								exitCode: result.outcome.exitCode,
							} as TaskWaitDetails,
						};
					}
				}
			} finally {
				if (signal && onAbort) {
					signal.removeEventListener("abort", onAbort);
				}
				execution.settle();
			}
		},
	});
}
