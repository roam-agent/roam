/**
 * Detachable bash tool (roam).
 *
 * Wraps the upstream bash tool definition so a steering message, or a call
 * that blocked the turn past the hang watchdog's threshold, can end the turn
 * without killing the command (see background-tasks.ts for the full design):
 * the wrapped execute races the real execution against the registry's detach
 * request. On detach it resolves early with a placeholder result — the turn
 * ends, the queued steer is delivered at the immediate boundary (or the model
 * gets to decide whether a stuck call is hung), and the command keeps running
 * as a background task whose output is delivered when the process exits. The
 * placeholder hands the model the decision about that task: keep working with
 * it (task_wait), end it (task_kill, see tools/task-kill.ts), or leave it.
 *
 * Everything else stays upstream: output accumulation, temp-file spill,
 * timeout enforcement, and process-tree kill live in the wrapped definition.
 * The tool's own timeout still applies after detach, so detached tasks
 * cannot run forever. A run abort (Esc) before detach behaves exactly like
 * upstream; after detach the run's signal is unlinked, so only session
 * dispose (the registry's kill) or task_kill can stop the task.
 */

import { type BashToolOptions, createBashToolDefinition } from "../../../../../coding-agent/src/core/tools/bash.ts";
import type { BackgroundTaskRegistry, DetachRequest, TaskOutcome } from "../background-tasks.ts";
import { formatDuration } from "../hang-watchdog.ts";

type BashDefinition = ReturnType<typeof createBashToolDefinition>;
type BashExecute = BashDefinition["execute"];
type BashOnUpdate = Parameters<BashExecute>[3];
type BashUpdate = Parameters<NonNullable<BashOnUpdate>>[0];
type BashResult = Awaited<ReturnType<BashExecute>>;

/** Model-facing contract appended to the upstream bash guidelines. */
const DETACH_GUIDELINE =
	"A running bash call can be detached as a background task when the user steers mid-run, or when it has blocked the turn for 10 minutes and may be hung: the call then returns early with a task id while the command keeps running. A detached task is NOT finished — do not assume its effects are visible. Answer the user's message, then decide this command's fate: call task_wait with the task id when your next step depends on its result, call task_kill when the job it served is no longer wanted, otherwise leave it running and its output is delivered on completion. A steer that only asked a question does not end the job you were doing: resume that job in the same turn.";

/** Characters of output in a bash update; the liveness signal the watchdog reads. */
function updateChars(update: BashUpdate): number {
	let chars = 0;
	for (const block of update.content) {
		if (block.type === "text") chars += block.text.length;
	}
	return chars;
}

/** Builds the early tool result returned when the session detaches the command. */
function placeholderResult(taskId: number, command: string, request: DetachRequest): BashResult {
	return {
		content: [
			{
				type: "text",
				text:
					request.kind === "hang"
						? hangPlaceholderText(taskId, command, request)
						: steerPlaceholderText(taskId, command),
			},
		],
		details: undefined,
	};
}

function steerPlaceholderText(taskId: number, command: string): string {
	return (
		`Command detached as background task ${taskId}: "${command}" is still running.\n` +
		"- Do NOT assume it completed or that its effects (files, installs, state) are visible yet.\n" +
		"- Answer the user's message, then decide what happens to this command and say it in your answer:\n" +
		`  - still needed by the job you were doing: call task_wait with task_id ${taskId} when your next step depends on its result;\n` +
		`  - the message supersedes it, or it was the wrong move: call task_kill with task_id ${taskId};\n` +
		"  - otherwise leave it running: its output is delivered automatically when it finishes.\n" +
		"- A message that only asked a question does not end the job you were doing: resume that job in this same turn instead of stopping at the answer."
	);
}

/**
 * Placeholder for a call the hang watchdog detached: the model has to decide
 * whether the command is stuck, so it gets the liveness evidence and the
 * commands to check and stop the process.
 */
function hangPlaceholderText(
	taskId: number,
	command: string,
	request: Extract<DetachRequest, { kind: "hang" }>,
): string {
	const activity =
		request.outputChars === 0
			? `it wrote no output at all in ${formatDuration(request.elapsedMs)}`
			: `${request.outputChars} characters of output, none for ${formatDuration(request.silentMs)}`;
	return (
		`Command detached as background task ${taskId} after ${formatDuration(request.elapsedMs)} without finishing: "${command}". It may be hung.\n` +
		`- Liveness: ${activity}. A hung process is silent and burns no CPU; sample the CPU time twice to tell a slow command from a stuck one: ps -Ao pid,etime,time,pcpu,stat,command | grep <a stable fragment of the command>.\n` +
		`- If it is hung: call task_kill with task_id ${taskId} (or kill <pid>) and continue without it. Do NOT assume it completed or that its effects (files, installs, state) are visible.\n` +
		`- If it is still working: call task_wait with task_id ${taskId} when your next step depends on its result. Its output is also delivered automatically when it finishes.`
	);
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
		const gatedOnUpdate: BashOnUpdate = (partial) => {
			// No tool_execution_update events for a call that already resolved.
			if (onUpdate && !placeholderReturned) {
				onUpdate(partial);
			}
			// The hang watchdog reads output growth as liveness, so a silent command
			// can be told from a busy one; this is why the wrapper always subscribes.
			registry.noteOutput(toolCallId, updateChars(partial));
		};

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
				execution.detachRequested.then((request) => ({ kind: "detached" as const, request })),
			]);
			if (winner.kind === "detached") {
				const request = winner.request;
				placeholderReturned = true;
				execution.markPlaceholderReturned();
				// Background task from here on: the run's later aborts are not
				// the task's concern.
				unlinkRunSignal();
				return placeholderResult(taskId, params.command, request);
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
