/**
 * Background task registry for steer-detach (roam).
 *
 * Owns the executions that can be detached when a steering message arrives
 * mid-run (see in-flight-tools.ts for the decision, tools/detachable-bash.ts
 * and tools/task-wait.ts for the tool-side wrappers):
 *
 * - Detachable executions: each in-flight bash / task_wait call registers
 *   here and races its real work against `detachRequested`. When the session
 *   detaches (a steer arrived while everything in flight is detachable), the
 *   wrapper resolves its tool call early with a placeholder result so the
 *   turn ends and the queued steer is delivered at the immediate boundary.
 *   A steer never aborts anything: the underlying process keeps running.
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

/** Handle a detachable tool execution gets back from registration. */
export interface DetachableExecution {
	/** Resolves when the session requests a detach (a steer arrived mid-run). */
	readonly detachRequested: Promise<void>;
	/** Mark the early placeholder result as returned; arms the completion notification. */
	markPlaceholderReturned(): void;
	/** Call when the wrapped execute returns (either path); drops detachability. */
	settle(): void;
}

interface ExecutionRecord {
	readonly detachRequested: Promise<void>;
	resolveDetach: () => void;
	detachRequestedFlag: boolean;
	placeholderReturned: boolean;
	settled: boolean;
}

interface TaskRecord {
	readonly taskId: number;
	readonly command: string;
	readonly kill: () => void;
	readonly done: Promise<TaskOutcome>;
	outcome?: TaskOutcome;
	consumedByWaiter: boolean;
	/** Waiters blocked on this task right now; incremented synchronously at wait entry so the done handler (which runs before waiter continuations) sees them. */
	activeWaiters: number;
}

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
	private readonly tasks = new Map<number, TaskRecord>();
	private readonly taskIdByToolCallId = new Map<string, number>();
	private nextTaskId = 1;
	private notifier: ((content: string, details: BackgroundTaskCompletionDetails) => void) | undefined;
	private disposed = false;

	/**
	 * Bind the completion delivery (the session's sendCustomMessage path); set
	 * after session construction. `content` is the LLM-facing text, `details`
	 * the tool-shaped payload hosts render as a card.
	 */
	setNotifier(notifier: (content: string, details: BackgroundTaskCompletionDetails) => void): void {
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
		const task: TaskRecord = {
			taskId,
			command: info.command,
			kill: info.kill,
			done: info.done,
			consumedByWaiter: false,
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
			if (this.disposed || task.consumedByWaiter || task.activeWaiters > 0) {
				return;
			}
			if (record.placeholderReturned) {
				this.notifier?.(
					formatTaskCompletionNotification(taskId, info.command, outcome),
					formatTaskCompletionDetails(taskId, info.command, outcome),
				);
			}
		});
		return { taskId, execution };
	}

	/** True while the given in-flight tool call can be detached. */
	isDetachable(toolCallId: string): boolean {
		const record = this.executions.get(toolCallId);
		return record !== undefined && !record.settled;
	}

	/** Request detach for one execution; idempotent and a no-op once settled. */
	detach(toolCallId: string): void {
		const record = this.executions.get(toolCallId);
		if (!record || record.settled || record.detachRequestedFlag) {
			return;
		}
		record.detachRequestedFlag = true;
		record.resolveDetach();
	}

	/** Request detach for every in-flight execution (the steer path). */
	detachAll(): void {
		for (const toolCallId of [...this.executions.keys()]) {
			this.detach(toolCallId);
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
		let resolveDetach!: () => void;
		const detachRequested = new Promise<void>((resolve) => {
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
