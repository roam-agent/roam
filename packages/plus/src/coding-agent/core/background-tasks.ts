/**
 * Background task registry for steer-detach (roam).
 *
 * Owns the executions that can be detached when a steering message arrives
 * mid-run (see in-flight-tools.ts for the decision, tools/detachable-bash.ts
 * and tools/task-wait.ts for the tool-side wrappers):
 *
 * - Detachable executions: each in-flight bash / task_wait call registers
 *   here and races its real work against `detachRequested`. When the session
 *   detaches (a steer arrived while everything in flight is detachable, or a
 *   call blocked the turn past the hang watchdog's threshold, see
 *   hang-watchdog.ts), the wrapper resolves its tool call early with a
 *   placeholder result so the turn ends and the model regains control. A
 *   detach never aborts anything: the underlying process keeps running.
 * - Watched calls: every other tool registers here too
 *   (tools/watched-tool.ts) and races the same way, but only the hang
 *   watchdog detaches it. A steer detach stays limited to task calls: their
 *   work survives under a task id, which a wrapped tool cannot offer.
 * - Background tasks: a detached bash execution keeps accumulating output
 *   under a task id. `task_wait` blocks on it when the steering message
 *   needs the result; otherwise the outcome is delivered to the session as
 *   a follow-up / fresh-run custom message when the process exits.
 *
 * The registry is UI-free: completion text is handed to a notifier callback
 * the AgentSession binds to its sendCustomMessage delivery.
 */

/** Final state of a background task, mapped from the wrapped bash result. */
export interface TaskOutcome {
	/** "completed" when the command ran to an exit code, "failed" when the execution itself errored (abort, timeout, no shell). */
	status: "completed" | "failed";
	/** Formatted output text from the bash tool (carries truncation notice and full-output file path). */
	outputText: string;
	/** Exit code when the command produced one. */
	exitCode?: number;
}

/** Result of waiting on a background task. */
export type WaitForTaskResult =
	| { kind: "finished"; command: string; outcome: TaskOutcome }
	| { kind: "still-running" }
	| { kind: "unknown-task" };

/** Result of ending a background task on the model's decision. */
export type KillTaskResult =
	| { kind: "killed"; command: string }
	| { kind: "already-finished"; command: string; outcome: TaskOutcome }
	| { kind: "unknown-task" };

/**
 * Why a tool call is being resolved early. A steer hands the queued user
 * message back to the model; the hang watchdog hands it a call that blocked
 * the turn for too long, with the liveness evidence it needs to decide
 * whether the command is hung.
 */
export type DetachRequest =
	| { kind: "steer" }
	| { kind: "hang"; elapsedMs: number; silentMs: number; outputChars: number };

/** Handle a detachable tool execution gets back from registration. */
export interface DetachableExecution {
	/** Resolves with the request when the session detaches this execution. */
	readonly detachRequested: Promise<DetachRequest>;
	/** Mark the early placeholder result as returned; arms the completion notification. */
	markPlaceholderReturned(): void;
	/** Call when the wrapped execute returns (either path); drops detachability. */
	settle(): void;
}

/**
 * Hang evidence for a call no background task backs: how long it blocked the
 * turn before the watchdog gave up on it. There is no output signal for such
 * a call, so elapsed time is all the model gets.
 */
export interface WatchedCallDetach {
	elapsedMs: number;
}

/** Handle a watched call gets back from registration. */
export interface WatchedCall {
	/** Resolves when the hang watchdog detaches this call. */
	readonly detached: Promise<WatchedCallDetach>;
	/** Call when the wrapped execute returns (either path); stops the watch. */
	settle(): void;
}

interface WatchedCallRecord {
	readonly toolName: string;
	readonly startedAt: number;
	/** Completion text delivered if the call returns after its placeholder. */
	readonly done: Promise<string>;
	readonly detached: Promise<WatchedCallDetach>;
	resolveDetach: (detach: WatchedCallDetach) => void;
	detachedFlag: boolean;
	settled: boolean;
}

interface ExecutionRecord {
	readonly detachRequested: Promise<DetachRequest>;
	resolveDetach: (request: DetachRequest) => void;
	detachRequestedFlag: boolean;
	placeholderReturned: boolean;
	settled: boolean;
}

interface TaskRecord {
	readonly taskId: number;
	readonly command: string;
	readonly kill: () => void;
	readonly done: Promise<TaskOutcome>;
	readonly startedAt: number;
	/** Last time the output grew; equals startedAt while the command wrote nothing. */
	lastOutputAt: number;
	outputChars: number;
	outcome?: TaskOutcome;
	consumedByWaiter: boolean;
	/** The model ended the task (killTask): the outcome is the kill's failure, not news to deliver. */
	cancelled: boolean;
	/** Waiters blocked on this task right now; incremented synchronously at wait entry so the done handler (which runs before waiter continuations) sees them. */
	activeWaiters: number;
}

/**
 * A tool call that is still blocking the turn, as read by the hang watchdog:
 * a background task (output growth measures liveness) or a watched call (no
 * liveness signal exists for it — the model gets the elapsed time and has to
 * look at the call's own effects).
 */
export type BlockingCall =
	| {
			kind: "process";
			toolCallId: string;
			taskId: number;
			/** Wall clock when the tool call started running. */
			startedAt: number;
			/** Last output growth, or startedAt when the command wrote nothing yet. */
			lastOutputAt: number;
			outputChars: number;
	  }
	| {
			kind: "tool";
			toolCallId: string;
			toolName: string;
			/** Wall clock when the tool call started running. */
			startedAt: number;
	  };

/** Builds the completion text delivered to the session for a detached task. */
export function formatTaskCompletionNotification(taskId: number, command: string, outcome: TaskOutcome): string {
	const header =
		outcome.status === "completed"
			? `Background task ${taskId} ("${command}") finished with exit code ${outcome.exitCode ?? "unknown"}.`
			: `Background task ${taskId} ("${command}") failed: ${outcome.outputText}`;
	if (outcome.status === "failed") {
		return header;
	}
	return outcome.outputText.length > 0 ? `${header}\n\n${outcome.outputText}` : header;
}

/**
 * Tool identity of a background-task completion. The completion is delivered
 * as a custom message (the provider-safe injection path — appending a real
 * toolCall/toolResult pair mid-run would split an assistant call from its
 * result), but it is WRAPPED as a tool execution: the message's `details`
 * carry this tool-shaped payload so hosts can render the notice as a tool
 * card instead of a raw text dump.
 */
export const BACKGROUND_TASK_TOOL_NAME = "background_task";

/** Custom-message type used to deliver a background-task completion. */
export const BACKGROUND_TASK_FINISHED_CUSTOM_TYPE = "roam.task-finished";

/** Custom-message type used to deliver a watched call's result after it was detached. */
export const WATCHED_CALL_FINISHED_CUSTOM_TYPE = "roam.tool-finished";

/** Everything a late completion delivers to the session (see setNotifier). */
export interface DetachedCompletion {
	customType: typeof BACKGROUND_TASK_FINISHED_CUSTOM_TYPE | typeof WATCHED_CALL_FINISHED_CUSTOM_TYPE;
	/** LLM-facing text. */
	content: string;
	/** Tool-shaped payload hosts render as a card; only a task completion has one. */
	details?: BackgroundTaskCompletionDetails;
}

/** Tool-shaped payload carried in the completion custom message's `details`. */
export interface BackgroundTaskCompletionDetails {
	toolName: typeof BACKGROUND_TASK_TOOL_NAME;
	taskId: number;
	command: string;
	status: "completed" | "failed";
	exitCode: number | null;
	output: string;
}

/** Build the tool-shaped details (args + result in one) for a finished task. */
export function formatTaskCompletionDetails(
	taskId: number,
	command: string,
	outcome: TaskOutcome,
): BackgroundTaskCompletionDetails {
	return {
		toolName: BACKGROUND_TASK_TOOL_NAME,
		taskId,
		command,
		status: outcome.status,
		exitCode: outcome.exitCode ?? null,
		output: outcome.outputText,
	};
}

export class BackgroundTaskRegistry {
	private readonly executions = new Map<string, ExecutionRecord>();
	private readonly calls = new Map<string, WatchedCallRecord>();
	private readonly tasks = new Map<number, TaskRecord>();
	private readonly taskIdByToolCallId = new Map<string, number>();
	private nextTaskId = 1;
	private notifier: ((completion: DetachedCompletion) => void) | undefined;
	private disposed = false;

	/**
	 * Bind the completion delivery (the session's sendCustomMessage path); set
	 * after session construction. The completion carries the LLM-facing text,
	 * and for a task the tool-shaped payload hosts render as a card.
	 */
	setNotifier(notifier: (completion: DetachedCompletion) => void): void {
		this.notifier = notifier;
	}

	/**
	 * Register an in-flight detachable execution (task_wait). Bash tasks use
	 * registerTask instead, which also registers an execution.
	 */
	registerExecution(toolCallId: string): DetachableExecution {
		return this.addExecution(toolCallId).execution;
	}

	/**
	 * Register a detachable bash execution and its background task record.
	 * `done` must never reject (map errors into a failed TaskOutcome) and
	 * `kill` must terminate the process tree.
	 */
	registerTask(
		toolCallId: string,
		info: { command: string; kill: () => void; done: Promise<TaskOutcome> },
	): { taskId: number; execution: DetachableExecution } {
		const { execution, record } = this.addExecution(toolCallId);
		const taskId = this.nextTaskId++;
		const startedAt = Date.now();
		const task: TaskRecord = {
			taskId,
			command: info.command,
			kill: info.kill,
			done: info.done,
			startedAt,
			lastOutputAt: startedAt,
			outputChars: 0,
			consumedByWaiter: false,
			cancelled: false,
			activeWaiters: 0,
		};
		this.tasks.set(taskId, task);
		this.taskIdByToolCallId.set(toolCallId, taskId);
		void info.done.then((outcome) => {
			task.outcome = outcome;
			// Notify only when the placeholder was actually returned to the model
			// (a normally-completed call already delivered its real result) and no
			// task_wait is consuming the outcome. The record is read through this
			// closure because settle() removes it from the executions map long
			// before a detached task's done resolves.
			if (this.disposed || task.cancelled || task.consumedByWaiter || task.activeWaiters > 0) {
				return;
			}
			if (record.placeholderReturned) {
				this.notifier?.({
					customType: BACKGROUND_TASK_FINISHED_CUSTOM_TYPE,
					content: formatTaskCompletionNotification(taskId, info.command, outcome),
					details: formatTaskCompletionDetails(taskId, info.command, outcome),
				});
			}
		});
		return { taskId, execution };
	}

	/**
	 * Register an in-flight tool call that no background task backs — every
	 * tool except the bash wrapper and task_wait (see tools/watched-tool.ts).
	 * Only the hang watchdog detaches it. `done` is the completion text
	 * delivered if the call returns after the watchdog detached it; it must
	 * never reject.
	 */
	watchCall(toolCallId: string, toolName: string, done: Promise<string>): WatchedCall {
		let resolveDetach!: (detach: WatchedCallDetach) => void;
		const detached = new Promise<WatchedCallDetach>((resolve) => {
			resolveDetach = resolve;
		});
		const record: WatchedCallRecord = {
			toolName,
			startedAt: Date.now(),
			done,
			detached,
			resolveDetach,
			detachedFlag: false,
			settled: false,
		};
		this.calls.set(toolCallId, record);
		void done.then((content) => {
			// Gated on the detach itself, which is set before this can run: a call
			// that finished on its own needs no delivery, a detached one does. The
			// gating cannot hang off the placeholder being returned — that happens
			// after the detach race resolves and could be queued later than this.
			if (this.disposed || !record.detachedFlag) {
				return;
			}
			this.notifier?.({ customType: WATCHED_CALL_FINISHED_CUSTOM_TYPE, content });
		});
		return {
			detached,
			settle: () => {
				record.settled = true;
				this.calls.delete(toolCallId);
			},
		};
	}

	/**
	 * True while the given in-flight call belongs to a detachable execution
	 * (the bash wrapper, task_wait) and can be detached by a steer. A watched
	 * call is not steer-detachable: its work would not survive the detach.
	 */
	isDetachable(toolCallId: string): boolean {
		const record = this.executions.get(toolCallId);
		return record !== undefined && !record.settled;
	}

	/**
	 * Record a running task's output growth (the bash wrapper calls this from
	 * its update path; only growth counts as liveness).
	 */
	noteOutput(toolCallId: string, outputChars: number): void {
		const taskId = this.taskIdByToolCallId.get(toolCallId);
		const task = taskId === undefined ? undefined : this.tasks.get(taskId);
		if (!task || outputChars <= task.outputChars) {
			return;
		}
		task.outputChars = outputChars;
		task.lastOutputAt = Date.now();
	}

	/**
	 * Tool calls that are still blocking the turn — the hang watchdog's input.
	 * A call that already returned its placeholder is background work the model
	 * has been told about, so it is not listed.
	 */
	blockingCalls(): BlockingCall[] {
		const blocking: BlockingCall[] = [];
		for (const [toolCallId, taskId] of this.taskIdByToolCallId) {
			const task = this.tasks.get(taskId);
			const record = this.executions.get(toolCallId);
			if (!task || task.outcome || !record || record.placeholderReturned) {
				continue;
			}
			blocking.push({
				kind: "process",
				toolCallId,
				taskId,
				startedAt: task.startedAt,
				lastOutputAt: task.lastOutputAt,
				outputChars: task.outputChars,
			});
		}
		for (const [toolCallId, call] of this.calls) {
			if (call.settled || call.detachedFlag) {
				continue;
			}
			blocking.push({ kind: "tool", toolCallId, toolName: call.toolName, startedAt: call.startedAt });
		}
		return blocking;
	}

	/**
	 * Detach a call the hang watchdog found blocking past its threshold: a task
	 * call gets the hang reason (its wrapper formats the process evidence), a
	 * watched call gets its elapsed time. A call that settled between the
	 * watchdog's scan and this call is no longer watchable and stays as it is.
	 */
	detachBlockedCall(call: BlockingCall, now: number): void {
		if (call.kind === "process") {
			this.detach(call.toolCallId, {
				kind: "hang",
				elapsedMs: now - call.startedAt,
				silentMs: now - call.lastOutputAt,
				outputChars: call.outputChars,
			});
			return;
		}
		const record = this.calls.get(call.toolCallId);
		if (!record || record.settled || record.detachedFlag) {
			return;
		}
		record.detachedFlag = true;
		record.resolveDetach({ elapsedMs: now - call.startedAt });
	}

	/** Request detach for one execution; idempotent and a no-op once settled. */
	detach(toolCallId: string, request: DetachRequest): void {
		const record = this.executions.get(toolCallId);
		if (!record || record.settled || record.detachRequestedFlag) {
			return;
		}
		record.detachRequestedFlag = true;
		record.resolveDetach(request);
	}

	/** Request detach for every in-flight execution (the steer path). */
	detachAll(): void {
		for (const toolCallId of [...this.executions.keys()]) {
			this.detach(toolCallId, { kind: "steer" });
		}
	}

	/** The task id a tool call registered, if any (used by task_wait lookups). */
	taskIdForToolCall(toolCallId: string): number | undefined {
		return this.taskIdByToolCallId.get(toolCallId);
	}

	/** Wait for a task's outcome, up to timeoutMs; a delivered outcome suppresses the completion notification. */
	async waitForTask(taskId: number, timeoutMs: number): Promise<WaitForTaskResult> {
		const task = this.tasks.get(taskId);
		if (!task) {
			return { kind: "unknown-task" };
		}
		if (task.outcome) {
			task.consumedByWaiter = true;
			return { kind: "finished", command: task.command, outcome: task.outcome };
		}
		task.activeWaiters++;
		try {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), timeoutMs);
			});
			const settled = task.done.then((outcome) => ({ kind: "done" as const, outcome }));
			const result = await Promise.race([settled, timeout]);
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			if (result === "timeout") {
				return { kind: "still-running" };
			}
			task.consumedByWaiter = true;
			return { kind: "finished", command: task.command, outcome: result.outcome };
		} finally {
			task.activeWaiters--;
		}
	}

	/**
	 * End a running task on the model's decision (see tools/task-kill.ts): kill
	 * its process tree and suppress the completion notification, because the
	 * outcome is no longer wanted. The record keeps the kill's outcome, so a
	 * later wait still sees why the task stopped.
	 */
	killTask(taskId: number): KillTaskResult {
		const task = this.tasks.get(taskId);
		if (!task) {
			return { kind: "unknown-task" };
		}
		if (task.outcome) {
			return { kind: "already-finished", command: task.command, outcome: task.outcome };
		}
		task.cancelled = true;
		task.kill();
		return { kind: "killed", command: task.command };
	}

	/** Kill every still-running task's process tree and suppress further notifications (session dispose). */
	killAll(): void {
		this.disposed = true;
		for (const task of this.tasks.values()) {
			if (!task.outcome) {
				task.kill();
			}
		}
	}

	private addExecution(toolCallId: string): { execution: DetachableExecution; record: ExecutionRecord } {
		let resolveDetach!: (request: DetachRequest) => void;
		const detachRequested = new Promise<DetachRequest>((resolve) => {
			resolveDetach = resolve;
		});
		const record: ExecutionRecord = {
			detachRequested,
			resolveDetach,
			detachRequestedFlag: false,
			placeholderReturned: false,
			settled: false,
		};
		this.executions.set(toolCallId, record);
		const execution: DetachableExecution = {
			detachRequested,
			markPlaceholderReturned: () => {
				record.placeholderReturned = true;
			},
			settle: () => {
				record.settled = true;
				this.executions.delete(toolCallId);
				this.taskIdByToolCallId.delete(toolCallId);
			},
		};
		return { execution, record };
	}
}
