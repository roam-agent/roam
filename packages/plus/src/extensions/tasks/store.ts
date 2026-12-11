/**
 * File-backed task store for the TaskCreate/TaskUpdate/TaskList/TaskGet tools
 * (Claude Code-style task tracking, adapted from openclaude's V2 task system).
 *
 * Tasks live under <base agent dir>/tasks/<listId>/<id>.json, one JSON file per
 * task. <listId> is the session id, so each session gets its own list. The base
 * agent dir is the install's, not the profile's: profiles only isolate settings
 * (see profile-settings.ts), so the lists of a session stay reachable from any
 * profile. A `.highwatermark` file
 * keeps ids unique within a batch (deleted ids are not reused); when the
 * list is empty — a fresh session, the stale-run cleanup, or every task
 * deleted — the sequence restarts at 1 for the new bunch of tasks.
 *
 * Writes are atomic (tmp file + rename) and serialized through an in-process
 * promise queue. Cross-process writers of the same list are not expected (a
 * session owns its list; sub-agent children run with their own session), so
 * no file locking is used.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "../../../../coding-agent/src/config.ts";
import { getBaseAgentDir } from "../../coding-agent/core/profile-settings.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface Task {
	id: string;
	subject: string;
	description: string;
	activeForm?: string;
	owner?: string;
	/**
	 * The model's assessment at creation time that this task is independent of
	 * the others in its batch and may run in parallel (e.g. in a sub-agent).
	 */
	async?: boolean;
	status: TaskStatus;
	blocks: string[];
	blockedBy: string[];
	metadata?: Record<string, unknown>;
}

export interface TaskCreateInput {
	subject: string;
	description: string;
	activeForm?: string;
	owner?: string;
	async?: boolean;
}

export interface TaskUpdateInput {
	subject?: string;
	description?: string;
	activeForm?: string;
	owner?: string;
	async?: boolean;
	status?: TaskStatus | "deleted";
	addBlocks?: string[];
	addBlockedBy?: string[];
}

export type TaskUpdateResult =
	| { task: Omit<Task, "status"> & { status: TaskStatus | "deleted" }; updatedFields: string[] }
	| { error: string };

const HIGHWATERMARK_FILE = ".highwatermark";

function sanitizeListId(listId: string): string {
	return listId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Listener notified with the full post-mutation task list. */
export type TaskListListener = (tasks: Task[]) => void;

// One store instance per list id per process, so subscribers (pinned widget,
// SDK hosts) and mutators (task tools) share the same listener set. All task
// state is derived from the files on disk, so sharing an instance is safe —
// the per-instance write queue additionally serializes writes across callers.
const listStores = new Map<string, TaskStore>();

export class TaskStore {
	private listDir: string;
	private queue: Promise<unknown> = Promise.resolve();
	private listeners = new Set<TaskListListener>();

	private constructor(listDir: string) {
		this.listDir = listDir;
	}

	/** Task store for a list id (normally the session id); singleton per process. */
	static forList(listId: string): TaskStore {
		const key = sanitizeListId(listId);
		let store = listStores.get(key);
		if (!store) {
			store = new TaskStore(path.join(getBaseAgentDir() ?? getAgentDir(), "tasks", key));
			listStores.set(key, store);
		}
		return store;
	}

	/** Direct constructor for tests with an injected directory. */
	static forDir(listDir: string): TaskStore {
		return new TaskStore(listDir);
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private ensureDir(): void {
		fs.mkdirSync(this.listDir, { recursive: true });
	}

	private taskPath(id: string): string {
		return path.join(this.listDir, `${id}.json`);
	}

	private readTask(id: string): Task | null {
		try {
			const raw = fs.readFileSync(this.taskPath(id), "utf-8");
			return JSON.parse(raw) as Task;
		} catch {
			return null;
		}
	}

	private writeTask(task: Task): void {
		this.ensureDir();
		const target = this.taskPath(task.id);
		const tmp = `${target}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, JSON.stringify(task, null, 2), { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(tmp, target);
	}

	private nextId(): string {
		this.ensureDir();
		// An empty list means a new bunch of tasks is starting, so the sequence
		// restarts at 1; otherwise the high-water mark keeps ids unique across
		// deletions within the batch.
		let current = 0;
		if (fs.readdirSync(this.listDir).some((f) => f.endsWith(".json"))) {
			try {
				current = Number.parseInt(fs.readFileSync(path.join(this.listDir, HIGHWATERMARK_FILE), "utf-8"), 10) || 0;
			} catch {
				/* no high-water mark yet */
			}
		}
		const next = current + 1;
		const target = path.join(this.listDir, HIGHWATERMARK_FILE);
		fs.writeFileSync(`${target}.tmp-${process.pid}`, String(next), { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(`${target}.tmp-${process.pid}`, target);
		return String(next);
	}

	create(input: TaskCreateInput): Promise<Task> {
		return this.enqueue(async () => {
			const task: Task = {
				id: this.nextId(),
				subject: input.subject,
				description: input.description,
				activeForm: input.activeForm,
				owner: input.owner,
				async: input.async,
				status: "pending",
				blocks: [],
				blockedBy: [],
			};
			this.writeTask(task);
			this.notify();
			return task;
		});
	}

	update(id: string, input: TaskUpdateInput): Promise<TaskUpdateResult> {
		return this.enqueue(async () => {
			const task = this.readTask(id);
			if (!task) return { error: `Task #${id} not found` };

			const updatedFields: string[] = [];
			const setField = <K extends "subject" | "description" | "activeForm" | "owner" | "async">(
				key: K,
				value: Task[K] | undefined,
			) => {
				if (value !== undefined && value !== task[key]) {
					task[key] = value;
					updatedFields.push(key);
				}
			};
			setField("subject", input.subject);
			setField("description", input.description);
			setField("activeForm", input.activeForm);
			setField("owner", input.owner);
			setField("async", input.async);

			if (input.status !== undefined) {
				if (input.status === "deleted") {
					try {
						fs.unlinkSync(this.taskPath(id));
					} catch {
						/* already gone */
					}
					updatedFields.push("status");
					this.notify();
					return { task: { ...task, status: "deleted" }, updatedFields };
				}
				if (input.status !== task.status) {
					task.status = input.status;
					updatedFields.push("status");
				}
			}

			if (input.addBlocks) {
				const added = input.addBlocks.filter((b) => !task.blocks.includes(b));
				if (added.length > 0) {
					task.blocks.push(...added);
					updatedFields.push("blocks");
				}
			}
			if (input.addBlockedBy) {
				const added = input.addBlockedBy.filter((b) => !task.blockedBy.includes(b));
				if (added.length > 0) {
					task.blockedBy.push(...added);
					updatedFields.push("blockedBy");
				}
			}

			this.writeTask(task);
			this.notify();
			return { task, updatedFields };
		});
	}

	get(id: string): Promise<Task | null> {
		return this.enqueue(async () => this.readTask(id));
	}

	/**
	 * Delete every task in the list, returning the number removed. The next
	 * create() starts a new bunch, so its id is 1 again (see nextId).
	 */
	clear(): Promise<number> {
		return this.enqueue(async () => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(this.listDir, { withFileTypes: true });
			} catch {
				return 0;
			}
			let removed = 0;
			for (const entry of entries) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				try {
					fs.unlinkSync(path.join(this.listDir, entry.name));
					removed++;
				} catch {
					/* skip unreadable files */
				}
			}
			if (removed > 0) this.notify();
			return removed;
		});
	}

	/**
	 * Subscribe to mutations of this list. Returns an unsubscribe function.
	 * Notifications are best-effort fan-out: a throwing listener never breaks
	 * the task operation that triggered it.
	 */
	subscribe(listener: TaskListListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		if (this.listeners.size === 0) return;
		void this.list().then(
			(tasks) => this.fanOut(tasks),
			() => {
				/* a failed re-read skips this notification round */
			},
		);
	}

	private fanOut(tasks: Task[]): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(tasks);
			} catch {
				/* listener errors must not break task operations */
			}
		}
	}

	/**
	 * Re-read the list and notify subscribers even when this process made no
	 * mutation: the refresh hook hosts call after a task check.
	 */
	refresh(): Promise<Task[]> {
		return this.list().then((tasks) => {
			this.fanOut(tasks);
			return tasks;
		});
	}

	/**
	 * All tasks sorted by numeric id. Tasks with `metadata._internal` are
	 * hidden, and `blockedBy` entries pointing at completed tasks are stripped.
	 */
	list(): Promise<Task[]> {
		return this.enqueue(async () => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(this.listDir, { withFileTypes: true });
			} catch {
				return [];
			}

			const tasks: Task[] = [];
			for (const entry of entries) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				try {
					const raw = fs.readFileSync(path.join(this.listDir, entry.name), "utf-8");
					const task = JSON.parse(raw) as Task;
					if (task.metadata?._internal) continue;
					tasks.push(task);
				} catch {
					/* skip unreadable files */
				}
			}

			const byId = new Map(tasks.map((t) => [t.id, t]));
			for (const task of tasks) {
				task.blockedBy = task.blockedBy.filter((id) => byId.get(id)?.status !== "completed");
			}

			tasks.sort((a, b) => Number(a.id) - Number(b.id));
			return tasks;
		});
	}
}

/** One-line summary used in tool result text: `#3 [in_progress] Fix auth bug (alice) [async] [blocked by #1]`. */
export function formatTaskLine(task: Omit<Task, "status"> & { status: string }): string {
	const parts = [`#${task.id}`, `[${task.status}]`, task.subject];
	if (task.owner) parts.push(`(${task.owner})`);
	if (task.async) parts.push("[async]");
	if (task.blockedBy.length > 0) parts.push(`[blocked by ${task.blockedBy.map((b) => `#${b}`).join(", ")}]`);
	return parts.join(" ");
}

/**
 * Subscribe to a session's task list, for embedding hosts that render a
 * native task panel (the roam desktop) instead of the CLI's pinned widget.
 * Fires once immediately with the current list, then after every mutation in
 * this process. In-process only: writers in another process (a separate CLI
 * on the same profile) are not observed — hosts run pi in-process, which this
 * covers. Returns an unsubscribe function.
 */
export function subscribeToTasks(listId: string, listener: TaskListListener): () => void {
	const store = TaskStore.forList(listId);
	void store.list().then(listener, () => {
		/* the initial snapshot is best-effort; mutations still notify later */
	});
	return store.subscribe(listener);
}

/**
 * Refresh a list's subscribers: re-read the files and fan out the current
 * list. The tasks extension calls this after a post-response task check so
 * the CLI widget and SDK hosts (roam desktop) repaint; hosts may also call it
 * when the list may have changed outside the store's mutation path.
 */
export function refreshTasks(listId: string): Promise<Task[]> {
	return TaskStore.forList(listId).refresh();
}
