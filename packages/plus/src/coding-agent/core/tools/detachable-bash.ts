/**
 * Detachable bash tool (roam).
 *
 * Wraps the upstream bash tool definition so a steering message can end the
 * turn without killing the command (see background-tasks.ts for the full
 * design): the wrapped execute races the real execution against the
 * registry's detach request. On detach it resolves early with a placeholder
 * result — the turn ends, the queued steer is delivered at the immediate
 * boundary, and the command keeps running as a background task whose output
 * is delivered when the process exits (or via task_wait when the steering
 * message needs the result).
 *
 * Everything else stays upstream: output accumulation, temp-file spill,
 * timeout enforcement, and process-tree kill live in the wrapped definition.
 * The tool's own timeout still applies after detach, so detached tasks
 * cannot run forever. A run abort (Esc) before detach behaves exactly like
 * upstream; after detach the run's signal is unlinked, so only session
 * dispose (the registry's kill) can stop the task.
 */

import { type BashToolOptions, createBashToolDefinition } from "../../../../../coding-agent/src/core/tools/bash.ts";
import type { BackgroundTaskRegistry, TaskOutcome } from "../background-tasks.ts";

type BashDefinition = ReturnType<typeof createBashToolDefinition>;
type BashExecute = BashDefinition["execute"];
type BashOnUpdate = Parameters<BashExecute>[3];
type BashResult = Awaited<ReturnType<BashExecute>>;

/** Model-facing contract appended to the upstream bash guidelines. */
const DETACH_GUIDELINE =
	"A running bash call can be detached as a background task when the user steers mid-run: the call then returns early with a task id while the command keeps running. A detached task is NOT finished — do not assume its effects are visible. Its output is delivered automatically on completion; call task_wait with the task id when your next step depends on its result.";

/** Builds the early tool result returned when a steer detaches the command. */
function placeholderResult(taskId: number, command: string): BashResult {
	return {
		content: [
			{
				type: "text",
				text:
					`Command detached as background task ${taskId}: "${command}" is still running.\n` +
					"- Do NOT assume it completed or that its effects (files, installs, state) are visible yet.\n" +
					"- Its output will be delivered automatically when it finishes.\n" +
					`- If the user's steering message depends on this command's result, call task_wait with task_id ${taskId} before proceeding.`,
			},
		],
		details: undefined,
	};
}

/** Maps a settled inner execution to the task outcome used for completion delivery. */
function toOutcome(result: BashResult): TaskOutcome {
	const text = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	return {
		status: "completed",
		outputText: text,
		// The wrapped bash tool always emits this structured shape on completion.
		exitCode: (result.structuredContent as { exit_code: number } | undefined)?.exit_code,
	};
}

function toFailureOutcome(error: unknown): TaskOutcome {
	return { status: "failed", outputText: error instanceof Error ? error.message : String(error) };
}

export function createDetachableBashToolDefinition(
	cwd: string,
	registry: BackgroundTaskRegistry,
	options?: BashToolOptions,
): BashDefinition {
	const definition = createBashToolDefinition(cwd, options);

	const execute: BashExecute = async (toolCallId, params, signal, onUpdate, ctx) => {
		// Combined signal: an abort before detach kills the command (upstream
		// behavior); the registry's kill aborts it after detach (session
		// dispose). The run's signal reaches the command through a link severed
		// at detach: a detached task is a background task the owning run no
		// longer controls, so a later run abort (e.g. the user stopping the run
		// that is answering their steer) must not kill it. AbortSignal.any
		// cannot be unlinked, hence the listener.
		const killController = new AbortController();
		const runLink = new AbortController();
		const forwardRunAbort = () => runLink.abort();
		if (signal) {
			if (signal.aborted) runLink.abort();
			else signal.addEventListener("abort", forwardRunAbort, { once: true });
		}
		const unlinkRunSignal = () => signal?.removeEventListener("abort", forwardRunAbort);
		const combinedSignal = AbortSignal.any([runLink.signal, killController.signal]);
		let placeholderReturned = false;
		const gatedOnUpdate: BashOnUpdate = onUpdate
			? (partial) => {
					// No tool_execution_update events for a call that already resolved.
					if (!placeholderReturned) {
						onUpdate(partial);
					}
				}
			: undefined;

		const innerPromise = definition.execute(toolCallId, params, combinedSignal, gatedOnUpdate, ctx);
		// Never rejects; both consumers below attach handlers, so no unhandled rejection.
		const done: Promise<TaskOutcome> = innerPromise.then(
			(result) => toOutcome(result),
			(error: unknown) => toFailureOutcome(error),
		);
		const { taskId, execution } = registry.registerTask(toolCallId, {
			command: params.command,
			kill: () => killController.abort(),
			done,
		});

		try {
			const winner = await Promise.race([
				innerPromise.then((result) => ({ kind: "completed" as const, result })),
				execution.detachRequested.then(() => ({ kind: "detached" as const })),
			]);
			if (winner.kind === "detached") {
				placeholderReturned = true;
				execution.markPlaceholderReturned();
				// Background task from here on: the run's later aborts are not
				// the task's concern.
				unlinkRunSignal();
				return placeholderResult(taskId, params.command);
			}
			return winner.result;
		} finally {
			execution.settle();
			// No-op when the detach branch already removed the listener.
			unlinkRunSignal();
		}
	};

	return {
		...definition,
		execute,
		promptGuidelines: [...(definition.promptGuidelines ?? []), DETACH_GUIDELINE],
	};
}
