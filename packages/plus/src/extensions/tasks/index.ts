/**
 * Task tracking tools (Claude Code-style, adapted from openclaude's V2 task
 * system): TaskCreate / TaskUpdate / TaskList / TaskGet, backed by a
 * file-per-task store under <agentDir>/tasks/<sessionId>/, plus a /tasks
 * command and a ctrl+shift+t shortcut opening a task-list overlay. Whenever
 * the session's list is non-empty, a pinned widget above the editor shows the
 * tasks at a glance; the store's subscription notifies it on every mutation.
 * A user-started run (the session was idle, so leftover tasks belong to
 * finished or abandoned work) wipes the list first unless a task is still in
 * progress, so each new job starts from a fresh batch; hosts embedding pi (the
 * roam desktop) observe the same wipe through subscribeToTasks. After each
 * completed response the extension runs one hidden check turn: the model adds,
 * removes, or re-statuses tasks (and clears a finished list), then the list is
 * refreshed for the CLI widget and SDK hosts. While open tasks remain, a second
 * hidden turn starts the next one, so the run keeps working the list to
 * completion instead of stopping after every response; the user interrupts
 * with Esc like any other run. The check only runs at a final answer, so a long
 * stretch of tool rounds could leave a task in_progress for its whole duration:
 * every few rounds that touched no task, a short hidden reminder carries the
 * current list back so statuses are corrected while the work happens, not
 * batched at the end. The check turn is the one turn with no work to do, so it
 * is also the one turn a model can hang: a model whose API cannot send an empty
 * assistant message answers it with a stub tool call instead (`TaskList`, `bash
 * true`), and since a tool call is not a final answer the run never settles.
 * The check therefore allows only the tools that mutate the list, for a bounded
 * number of rounds; any other call is refused with `terminate` and the run ends
 * right after that batch. Its reply is bookkeeping, not an answer: the text is
 * blanked before it reaches the transcript, so the check only moves tasks and
 * the user never sees a trailing `ok`.
 *
 * Use these to break multi-step work into trackable tasks: create the plan up
 * front, mark tasks in_progress while working on them, and complete them as
 * they finish.
 */

import { Text } from "@earendil-works/pi-tui";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	TurnEndEvent,
} from "../../../../coding-agent/src/core/extensions/types.ts";
import { PLAN_APPROVED_CHANNEL } from "../plan/events.ts";
import { TaskListComponent } from "./component.ts";
import { formatTaskLine, type Task, TaskStore } from "./store.ts";
import { TaskCreateParams, TaskGetParams, TaskListParams, TaskUpdateParams } from "./tools.ts";
import { renderTasksWidgetLines, tasksStatusText } from "./widget.ts";

export const TASKS_SECTION_NAME = "tasks";
/**
 * Nudge the model to actually use the task tools: without a system-prompt
 * mention they sit unused, and also surfaces the current list so a resumed
 * session can pick up where it left off. The tool signatures are spelled out
 * explicitly because extension tools have no snippet in the <tools> section —
 * without this the model has to discover them blind (flash-tier models in
 * particular just ignore the nudge and plow ahead with one tool at a time).
 */
export function buildTasksSection(tasks: Task[]): string {
	let section =
		"Task tracking: for any non-trivial multi-step request, break the work into tasks " +
		"with TaskCreate up front (typically 2-5 tasks covering the whole job). When creating a batch, decide " +
		"which tasks are independent of each other and can run in parallel (e.g. fanned out to sub-agents) and " +
		"mark those with async: true. Mark a task " +
		"in_progress when you start it and completed immediately when it finishes (in the same round as the " +
		"work, never batched at the end). Use " +
		"TaskUpdate for corrections and blocks/blockedBy when order matters; check state " +
		"with TaskList. Do not create tasks for trivial single-step requests. Leftover tasks " +
		"from earlier work are cleared automatically when a new request starts (unless one is " +
		"still in progress), so start each new job with a fresh batch.\n" +
		"While tasks remain open the run works the list to completion: after each response it checks the list, " +
		"then starts the next task (in_progress first, else the first pending task without open blockers) and " +
		"keeps going without waiting for the user. Do not stop between tasks or ask for confirmation; stop only " +
		"when every task is completed or only the user can unblock you. The user can interrupt with Esc.\n" +
		"Available tools:\n" +
		"- TaskCreate({ subject, description, activeForm?, owner?, async? }) — create a task; subject is a short " +
		'imperative ("Fix auth bug"), activeForm is the progress display ("Fixing auth bug"), async marks a task ' +
		"that can run in parallel with the others\n" +
		"- TaskUpdate({ taskId, status?, subject?, description?, activeForm?, addBlocks?, addBlockedBy?, owner?, async? }) — " +
		"status is pending | in_progress | completed | deleted (deleted removes); task ids are numeric strings\n" +
		"- TaskList({}) — list all tasks with ids and statuses\n" +
		"- TaskGet({ taskId }) — full details of one task";
	if (tasks.length > 0) {
		section += `\n\nCurrent tasks:\n${tasks.map(formatTaskLine).join("\n")}`;
	}
	return section;
}

function listIdFor(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId() || "default";
	} catch {
		/* fall back to the shared default list */
		return "default";
	}
}

function storeFor(ctx: ExtensionContext): TaskStore {
	return TaskStore.forList(listIdFor(ctx));
}

/**
 * Prompt for the hidden post-response check. The model decides what the list
 * needs: new tasks, removals, status changes, and cleanup once everything is
 * done. A check that has nothing to adjust must answer without a tool call:
 * models whose API drops an empty assistant message answer `ok` instead, which
 * is why the no-op answer is spelled out both ways. The check's `message_end`
 * handler blanks that reply before it is persisted or rendered, so the model has
 * a legal no-op answer while the user still sees nothing.
 */
function buildTaskCheckPrompt(tasks: Task[]): string {
	return [
		"Task check. Before the next step, review the task list against the work you just did.",
		"",
		"Current tasks:",
		tasks.map(formatTaskLine).join("\n"),
		"",
		"Apply the adjustments that are needed with TaskCreate / TaskUpdate:",
		"- add tasks for work the response uncovered and still remains",
		"- delete tasks that are no longer needed",
		"- set statuses to match reality: in_progress for what you are working on now, completed for finished work",
		"- if every task is completed and nothing remains, delete the completed tasks so the list starts clean",
		"If the list already matches reality, do nothing. Do not add commentary and call no tool: answer with an empty message, or just `ok` when you cannot send an empty one.",
		"TaskCreate and TaskUpdate are the only tools this check may call; any other call is refused and ends the run.",
		"The run continues by itself after this check: do not stop and do not wait for the user.",
	].join("\n");
}

/** Stop the queue after this many automatic turns in one run (safety cap). */
const MAX_CONTINUE_CYCLES = 30;

/**
 * Tool rounds that may pass without touching the list before a status reminder
 * rides the next round. The post-response check only runs at a final answer, so
 * without this a single long working turn can hold one task in_progress for
 * hundreds of rounds while the rest of the list never moves. Three rounds keeps
 * the list no further than a step or two behind the work.
 */
const ROUNDS_PER_STATUS_REMINDER = 3;

/** Tool calls that change the list; a round with one of these resets the reminder counter. */
const TASK_MUTATION_TOOLS = new Set(["TaskCreate", "TaskUpdate"]);

/**
 * Tool rounds the hidden check turn may spend before the queue stops it. The
 * check either adjusts the list in one round or has nothing to do, so this only
 * bounds a model that keeps calling the mutating tools instead of answering.
 */
const MAX_CHECK_TOOL_ROUNDS = 4;

/** Refusal the model gets for a tool call the check turn does not allow. */
const CHECK_TOOL_BLOCK_REASON =
	"The task check is complete: TaskCreate and TaskUpdate are the only tools it may call. Answer with text instead.";

/** Stop the queue after this many checks in a row that neither used a tool nor changed the list. */
const MAX_STALLED_CHECKS = 2;

/** The task to run next: an in-progress task first, else the first pending task without open blockers. */
export function nextRunnableTask(tasks: Task[]): Task | undefined {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const blocked = (task: Task): boolean =>
		task.blockedBy.some((id) => {
			const blocker = byId.get(id);
			return blocker !== undefined && blocker.status !== "completed";
		});
	return (
		tasks.find((task) => task.status === "in_progress" && !blocked(task)) ??
		tasks.find((task) => task.status === "pending" && !blocked(task))
	);
}

interface OpenTask {
	id: string;
	status: Task["status"];
	subject: string;
}

function openTasksOf(tasks: Task[]): OpenTask[] {
	return tasks
		.filter((task) => task.status !== "completed")
		.map((task) => ({ id: task.id, status: task.status, subject: task.subject }));
}

/** Field-by-field compare: a check only counts as progress when it changed an open task. */
function sameOpenTasks(a: OpenTask[], b: OpenTask[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const other = b[i];
		if (
			other === undefined ||
			a[i].id !== other.id ||
			a[i].status !== other.status ||
			a[i].subject !== other.subject
		) {
			return false;
		}
	}
	return true;
}

/**
 * Prompt for the hidden turn that starts the next task. It names the one task to
 * do now and the rules that keep the queue moving: no stopping between tasks,
 * no waiting for confirmation, and a stop only when only the user can unblock.
 */
function buildTaskQueuePrompt(tasks: Task[], next: Task): string {
	return [
		`Task queue. Continue with the next task: #${next.id} ${next.subject}`,
		...(next.description ? ["", `What it asks for: ${next.description}`] : []),
		"",
		"Current tasks:",
		tasks.map(formatTaskLine).join("\n"),
		"",
		"Rules:",
		"- mark this task in_progress with TaskUpdate before you start, unless it already is",
		"- do the work now, end to end, then mark it completed the moment it is done",
		"- then continue with the next task right away: do not stop, do not ask for confirmation, do not wait for the user",
		"- if the task turns out to be unnecessary, delete it and continue",
		"- if new work appears, add it with TaskCreate",
		"- if only the user can unblock you, say what you need and stop",
		"The run keeps going automatically until every task is completed; the user can interrupt it at any time.",
	].join("\n");
}

/**
 * Prompt for the hidden reminder that rides a tool round when the list has not
 * been touched for a while: the check turn only runs at a final answer, so a
 * long working turn would otherwise keep one task in_progress from first tool
 * call to last and leave the rest of the list untouched until the run settles.
 */
function buildStatusReminder(tasks: Task[], rounds: number): string {
	const current = tasks.find((task) => task.status === "in_progress");
	return [
		`Task status reminder: ${rounds} tool rounds since the last task update.`,
		"",
		"Current tasks:",
		tasks.map(formatTaskLine).join("\n"),
		"",
		current
			? `If the work you just did finished #${current.id} ${current.subject}, mark it completed now, and mark the task you are starting in_progress — in this round, before the next step.`
			: "Mark the task you are working on in_progress, and mark each task completed the moment its work is done — in this round, before the next step.",
		"Update statuses where the work happens; never batch them to the end of the run.",
	].join("\n");
}

/**
 * Push the task list into the pinned widget (above the editor) and the footer
 * status row. Both are no-ops outside the interactive TUI (print/rpc/SDK
 * hosts), so this is safe to call from every mode.
 */
function syncTasksWidget(ctx: ExtensionContext, tasks: Task[]): void {
	ctx.ui.setWidget("tasks", renderTasksWidgetLines(tasks, ctx.ui.theme), { placement: "aboveEditor" });
	ctx.ui.setStatus("tasks", tasksStatusText(tasks, ctx.ui.theme));
}

// Widget subscription for the current session; replaced on every
// session_start (session replacement resets extension UI, /reload included).
let widgetUnsubscribe: (() => void) | undefined;

async function showTaskOverlay(ctx: ExtensionCommandContext | ExtensionContext): Promise<void> {
	const store = storeFor(ctx);
	const tasks = await store.list();
	if (ctx.mode !== "tui") {
		// Hosts without the TUI overlay (desktop, RPC) get the list as a notification —
		// the same fallback /memory uses; hosts like Roam also render tasks natively.
		ctx.ui.notify(tasks.length === 0 ? "No tasks." : tasks.map((t) => formatTaskLine(t)).join("\n"), "info");
		return;
	}
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		// Live overlay: the task check and the queue run repaint it while it is open.
		let unsubscribe = (): void => {};
		const component = new TaskListComponent(tasks, theme, () => {
			unsubscribe();
			done();
		});
		unsubscribe = store.subscribe((next) => {
			component.setTasks(next);
			tui.requestRender();
		});
		return component;
	});
}

export interface RegisterTasksOptions {
	/**
	 * Register the TUI-only surface: the ctrl+shift+t shortcut and the pinned
	 * widget. SDK hosts render the task list natively (subscribeToTasks) and
	 * pass false. The `/tasks` command is registered either way — in non-TUI
	 * hosts it lists the tasks as a notification. Defaults to true.
	 */
	tui?: boolean;
}

export function registerTasks(pi: ExtensionAPI, options: RegisterTasksOptions = {}): void {
	const { tui = true } = options;
	// Per-run state for the post-response task check and the task queue.
	// `phase` names the hidden turn in flight: "checking" while the check prompt
	// runs, "working" while the queue prompt runs. `checkedForResponse` keeps it
	// to one check per response, and the counters bound the automatic loop.
	let phase: "idle" | "checking" | "working" = "idle";
	let checkedForResponse = false;
	let approvedThisRun = false;
	let continueCycles = 0;
	let stalledChecks = 0;
	let workedSinceContinue = false;
	let lastOpenTasks: OpenTask[] = [];
	// Tool rounds since the last TaskCreate/TaskUpdate, so a long working turn
	// gets a status reminder instead of holding stale statuses until the check.
	let roundsWithoutTaskMutation = 0;
	// Tool rounds the check turn has spent, bounding a model that keeps calling
	// the list tools instead of ending the check.
	let checkToolRounds = 0;
	// Prompt nudge + current-list recall, mirroring the memory extension.
	// Stale cleanup: a user-started run means the session was idle, so any
	// leftover list belongs to finished or abandoned work — wipe it unless a
	// task is still in progress (an interrupted job the user may resume and
	// continue). Custom triggerTurn runs (mid-run compaction resume) never
	// clear, and the section below is built from the post-cleanup list.
	pi.on("before_agent_start", async (event, ctx) => {
		phase = "idle";
		checkedForResponse = false;
		approvedThisRun = false;
		continueCycles = 0;
		stalledChecks = 0;
		workedSinceContinue = false;
		lastOpenTasks = [];
		roundsWithoutTaskMutation = 0;
		checkToolRounds = 0;
		const store = storeFor(ctx);
		if (event.messageType === "user") {
			const tasks = await store.list();
			if (tasks.length > 0 && !tasks.some((t) => t.status === "in_progress")) {
				await store.clear();
			}
		}
		event.systemPromptOptions.sections[TASKS_SECTION_NAME] = buildTasksSection(await store.list());
	});

	pi.events.on(PLAN_APPROVED_CHANNEL, () => {
		approvedThisRun = true;
	});

	/**
	 * Runs after a check turn: re-reads the list, then starts the next task or
	 * stops the queue. Returns the hidden queue turn (`continue: true`) while
	 * open work remains, so the run never settles between tasks.
	 */
	async function continueTaskQueue(
		event: TurnEndEvent,
		ctx: ExtensionContext,
		store: TaskStore,
	): Promise<{ entries: TurnEndEvent["entries"]; continue: true } | undefined> {
		const tasks = await store.list();
		const next = nextRunnableTask(tasks);
		const open = tasks.filter((task) => task.status !== "completed");
		const snapshot = openTasksOf(tasks);
		// Progress means the check changed the open list or the queue turn did real
		// work; a model that only answers without tools and without list changes
		// gets two checks before the queue stops instead of looping forever.
		const stalled = !workedSinceContinue && sameOpenTasks(snapshot, lastOpenTasks);
		lastOpenTasks = snapshot;
		workedSinceContinue = false;
		stalledChecks = stalled ? stalledChecks + 1 : 0;
		checkedForResponse = false;

		if (open.length === 0) return undefined;
		if (!next) {
			ctx.ui.notify("Task queue paused: every open task is blocked by another open task.", "warning");
			return undefined;
		}
		if (stalledChecks >= MAX_STALLED_CHECKS) {
			ctx.ui.notify(
				`Task queue paused: no progress after ${MAX_STALLED_CHECKS} checks. Send a message to continue.`,
				"warning",
			);
			return undefined;
		}
		if (continueCycles >= MAX_CONTINUE_CYCLES) {
			ctx.ui.notify(
				`Task queue paused after ${MAX_CONTINUE_CYCLES} automatic turns. Send a message to continue.`,
				"warning",
			);
			return undefined;
		}
		continueCycles++;
		phase = "working";
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "tasks:continue",
					content: buildTaskQueuePrompt(tasks, next),
					display: false,
				},
			],
			continue: true,
		};
	}

	// Post-response loop: at the final answer of a turn, check the list (add,
	// remove, re-status, clean up), then start the next open task. Both steps are
	// hidden continuation turns in the same run; a run only settles when nothing
	// open remains, the user interrupts, or a guard stops it.
	pi.on("turn_end", async (event, ctx) => {
		const store = storeFor(ctx);
		if (event.outcome !== "completed") {
			phase = "idle";
			roundsWithoutTaskMutation = 0;
			return;
		}
		if (event.toolResults.length > 0) {
			if (phase === "checking") checkToolRounds++;
			// A working round (the model called tools) keeps the run going by itself,
			// so nothing here ends the turn — but the check only runs at a final
			// answer, so a long stretch of tool work would leave the list stale the
			// whole time. Count the rounds that left the list alone and carry a short
			// reminder into the next one instead of waiting for the run to settle.
			const touched = event.toolResults.some((result) => TASK_MUTATION_TOOLS.has(result.toolName ?? ""));
			roundsWithoutTaskMutation = touched ? 0 : roundsWithoutTaskMutation + 1;
			if (phase === "working") workedSinceContinue = true;
			const rounds = roundsWithoutTaskMutation;
			if (phase !== "checking" && rounds >= ROUNDS_PER_STATUS_REMINDER) {
				const tasks = await store.list();
				roundsWithoutTaskMutation = 0;
				if (tasks.some((task) => task.status !== "completed")) {
					return {
						entries: [
							...event.entries,
							{
								type: "custom_message",
								customType: "tasks:status",
								content: buildStatusReminder(tasks, rounds),
								display: false,
							},
						],
					};
				}
			}
			return;
		}
		if (phase === "checking") {
			phase = "idle";
			// Refresh right after the check so the CLI widget and SDK hosts
			// (roam desktop) repaint, then hand out the next task.
			await store.refresh();
			return continueTaskQueue(event, ctx, store);
		}
		if (phase === "working") phase = "idle";
		// Final answer of a user-started run or of a queue turn: check first.
		if (checkedForResponse) return;
		const tasks = await store.list();
		if (tasks.length === 0 && !approvedThisRun) return;
		checkedForResponse = true;
		approvedThisRun = false;
		phase = "checking";
		checkToolRounds = 0;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "tasks:check",
					content:
						tasks.length > 0
							? buildTaskCheckPrompt(tasks)
							: "Task check. The approved plan has no task list yet. Create it now: call TaskCreate once per implementation step in the approved plan (subject = the step, description = what to do and why), mark the task you are working on in_progress, then continue. Do not add commentary.",
					display: false,
				},
			],
			continue: true,
		};
	});

	// The check turn is the fallback for a model that answers it with a tool call
	// instead of text: with no work to do, such a model substitutes a stub call
	// (`TaskList`, `bash true`) every round, and because a tool-call stop is not a
	// final answer the run never settles (kimi-for-coding, 223 rounds on
	// 2026-12-18). A refused call carries `terminate`, and a batch whose calls all
	// block ends the run right after it (see shouldTerminateToolBatch in
	// packages/agent/src/agent-loop.ts), so the check costs a single round.
	pi.on("tool_call", (event) => {
		if (phase !== "checking") return;
		if (TASK_MUTATION_TOOLS.has(event.toolName) && checkToolRounds < MAX_CHECK_TOOL_ROUNDS) return;
		return { block: true, terminate: true, reason: CHECK_TOOL_BLOCK_REASON };
	});

	// The check turn has no answer to give the user: it adjusts the list and is
	// silent. Its no-op reply is `ok` (or a line of commentary), which hosts would
	// render as a trailing assistant bubble after every response; blanking the
	// text keeps the check to the list tools alone. Hosts render an empty
	// assistant message as nothing, and the wire skips it ("Skip assistant
	// messages that have no content and no tool calls"). Thinking and tool calls
	// stay: providers replay them, and the tool calls are the list updates the
	// check exists for. An errored answer keeps its text so the failure is visible.
	pi.on("message_end", (event) => {
		if (phase !== "checking") return;
		const message = event.message;
		if (message.role !== "assistant") return;
		if (message.stopReason === "aborted" || message.stopReason === "error" || message.errorMessage) return;
		if (!message.content.some((block) => block.type === "text" && block.text.trim())) return;
		return { message: { ...message, content: message.content.filter((block) => block.type !== "text") } };
	});

	// An interrupted run (Esc) or one that ends inside a hidden turn resets the
	// queue; the refresh drops whatever the last turn left for the UI, and the
	// next user message starts a fresh cycle.
	pi.on("agent_end", async (_event, ctx) => {
		const pending = phase !== "idle";
		phase = "idle";
		checkedForResponse = false;
		if (pending) await storeFor(ctx).refresh();
	});

	// Pinned task widget above the editor: subscribe to the session's list and
	// re-render on every mutation. The widget slot is cleared on session
	// replacement, so this re-sets it on every session_start (/reload too);
	// with no open tasks the widget renders nothing and the slot collapses.
	if (tui) {
		pi.on("session_start", async (_event, ctx) => {
			const store = storeFor(ctx);
			widgetUnsubscribe?.();
			syncTasksWidget(ctx, await store.list());
			widgetUnsubscribe = store.subscribe((tasks) => syncTasksWidget(ctx, tasks));
		});
	}

	pi.registerTool({
		name: "TaskCreate",
		label: "Task Create",
		description:
			"Create a new task in the session's task list. Use proactively to break down multi-step work: " +
			"create 2-5 tasks up front for anything non-trivial, then update statuses as you go.",
		parameters: TaskCreateParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const store = storeFor(ctx);
			const task = await store.create({
				activeForm: params.activeForm,
				async: params.async,
				description: params.description,
				owner: params.owner,
				subject: params.subject,
			});
			return {
				content: [{ type: "text", text: `Created ${formatTaskLine(task)}` }],
				details: { task },
			};
		},

		renderCall(args, theme, _context) {
			const text = theme.fg("toolTitle", theme.bold("TaskCreate ")) + theme.fg("accent", `"${args.subject}"`);
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const text = result.content[0];
			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", text?.type === "text" ? text.text : ""), 0, 0);
		},
	});

	pi.registerTool({
		name: "TaskUpdate",
		label: "Task Update",
		description:
			"Update a task: set status (pending/in_progress/completed/deleted), edit fields, or add " +
			"blocks/blockedBy dependencies between task ids. Mark a task in_progress before starting it " +
			"and completed right after finishing it.",
		parameters: TaskUpdateParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const store = storeFor(ctx);
			const result = await store.update(params.taskId, params);
			if ("error" in result) throw new Error(result.error);
			const { task, updatedFields } = result;
			return {
				content: [
					{
						type: "text",
						text:
							updatedFields.length > 0
								? `Updated #${task.id} (${updatedFields.join(", ")})\n${formatTaskLine(task)}`
								: `No changes for #${task.id}`,
					},
				],
				details: { success: true, taskId: task.id, updatedFields, statusChange: params.status },
			};
		},

		renderCall(args, theme, _context) {
			const status = args.status ? theme.fg("accent", args.status) : theme.fg("dim", "update");
			const text = `${theme.fg("toolTitle", theme.bold("TaskUpdate "))}${theme.fg("accent", `#${args.taskId}`)} ${status}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, _theme, _context) {
			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "", 0, 0);
		},
	});

	pi.registerTool({
		name: "TaskList",
		label: "Task List",
		description: "List all tasks in the session's task list with status, owner, and blockers.",
		parameters: TaskListParams,

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const store = storeFor(ctx);
			const tasks = await store.list();
			return {
				content: [
					{
						type: "text",
						text: tasks.length > 0 ? tasks.map(formatTaskLine).join("\n") : "No tasks",
					},
				],
				details: {
					tasks: tasks.map((t) => ({
						async: t.async,
						blockedBy: t.blockedBy,
						id: t.id,
						owner: t.owner,
						status: t.status,
						subject: t.subject,
					})),
				},
			};
		},

		renderCall(_args, theme, _context) {
			return new Text(theme.fg("toolTitle", theme.bold("TaskList")), 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as
				| { tasks: { async?: boolean; id: string; subject: string; status: string }[] }
				| undefined;
			const text = result.content[0];
			if (!details || details.tasks.length === 0) {
				return new Text(theme.fg("dim", text?.type === "text" ? text.text : "No tasks"), 0, 0);
			}
			const display = expanded ? details.tasks : details.tasks.slice(0, 5);
			let listText = theme.fg("muted", `${details.tasks.length} task(s):`);
			for (const t of display) {
				const check =
					t.status === "completed"
						? theme.fg("success", "✓")
						: t.status === "in_progress"
							? theme.fg("warning", "◐")
							: theme.fg("dim", "○");
				listText += `\n${check} ${theme.fg("accent", `#${t.id}`)} ${t.status === "completed" ? theme.fg("dim", t.subject) : theme.fg("muted", t.subject)}`;
				if (t.async) listText += theme.fg("dim", " [async]");
			}
			if (!expanded && details.tasks.length > 5) {
				listText += `\n${theme.fg("dim", `... ${details.tasks.length - 5} more`)}`;
			}
			return new Text(listText, 0, 0);
		},
	});

	pi.registerTool({
		name: "TaskGet",
		label: "Task Get",
		description: "Get full details of a single task by id, including description and dependencies.",
		parameters: TaskGetParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const store = storeFor(ctx);
			const task = await store.get(params.taskId);
			if (!task) throw new Error(`Task #${params.taskId} not found`);
			const blockedBy =
				task.blockedBy.length > 0 ? `\nBlocked by: ${task.blockedBy.map((b) => `#${b}`).join(", ")}` : "";
			const blocks = task.blocks.length > 0 ? `\nBlocks: ${task.blocks.map((b) => `#${b}`).join(", ")}` : "";
			return {
				content: [
					{
						type: "text",
						text: `${formatTaskLine(task)}\n${task.description}${blockedBy}${blocks}`,
					},
				],
				details: { task },
			};
		},

		renderCall(args, theme, _context) {
			return new Text(theme.fg("toolTitle", theme.bold("TaskGet ")) + theme.fg("accent", `#${args.taskId}`), 0, 0);
		},

		renderResult(result, _options, _theme, _context) {
			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "", 0, 0);
		},
	});

	pi.registerCommand("tasks", {
		description: "Show the session's task list",
		handler: async (_args, ctx) => {
			await showTaskOverlay(ctx);
		},
	});

	if (tui) {
		// ctrl+t is taken (thinking toggle / tree filter) and ctrl+y is the editor's
		// yank binding, so the task list gets ctrl+shift+t.
		pi.registerShortcut("ctrl+shift+t", {
			description: "Show the task list",
			handler: async (ctx) => {
				await showTaskOverlay(ctx);
			},
		});
	}
}
