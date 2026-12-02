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
 * roam desktop) observe the same wipe through subscribeToTasks.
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
} from "../../../../coding-agent/src/core/extensions/types.ts";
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
		"in_progress when you start it and completed immediately when it finishes. Use " +
		"TaskUpdate for corrections and blocks/blockedBy when order matters; check state " +
		"with TaskList. Do not create tasks for trivial single-step requests. Leftover tasks " +
		"from earlier work are cleared automatically when a new request starts (unless one is " +
		"still in progress), so start each new job with a fresh batch.\n" +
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
	await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
		return new TaskListComponent(tasks, theme, () => done());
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
	// Prompt nudge + current-list recall, mirroring the memory extension.
	// Stale cleanup: a user-started run means the session was idle, so any
	// leftover list belongs to finished or abandoned work — wipe it unless a
	// task is still in progress (an interrupted job the user may resume and
	// continue). Custom triggerTurn runs (mid-run compaction resume) never
	// clear, and the section below is built from the post-cleanup list.
	pi.on("before_agent_start", async (event, ctx) => {
		const store = storeFor(ctx);
		if (event.messageType === "user") {
			const tasks = await store.list();
			if (tasks.length > 0 && !tasks.some((t) => t.status === "in_progress")) {
				await store.clear();
			}
		}
		event.systemPromptOptions.sections[TASKS_SECTION_NAME] = buildTasksSection(await store.list());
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
