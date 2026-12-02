/**
 * TypeBox parameter schemas for the TaskCreate/TaskUpdate/TaskList/TaskGet
 * tools (shapes adapted from openclaude's V2 task tools).
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const TaskCreateParams = Type.Object({
	subject: Type.String({ description: 'Short imperative subject, e.g. "Fix auth bug"' }),
	description: Type.String({ description: "Longer description with details and acceptance criteria" }),
	activeForm: Type.Optional(
		Type.String({ description: 'Subject in active form for progress display, e.g. "Fixing auth bug"' }),
	),
	owner: Type.Optional(Type.String({ description: "Owner name (e.g. a sub-agent)" })),
	async: Type.Optional(
		Type.Boolean({
			description:
				"True when this task is independent of the other tasks in the batch and can be executed in " +
				"parallel (e.g. by a sub-agent). Decide this when creating the batch.",
		}),
	),
});

export const TaskUpdateParams = Type.Object({
	taskId: Type.String({ description: 'Task id, e.g. "3"' }),
	subject: Type.Optional(Type.String()),
	description: Type.Optional(Type.String()),
	activeForm: Type.Optional(Type.String()),
	status: Type.Optional(
		Type.Unsafe<"pending" | "in_progress" | "completed" | "deleted">(
			StringEnum(["pending", "in_progress", "completed", "deleted"] as const, {
				description: "pending | in_progress | completed | deleted (deleted removes the task)",
			}),
		),
	),
	addBlocks: Type.Optional(Type.Array(Type.String(), { description: "Task ids this task blocks" })),
	addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "Task ids blocking this task" })),
	owner: Type.Optional(Type.String()),
	async: Type.Optional(
		Type.Boolean({ description: "Mark whether this task can be executed in parallel with the other tasks" }),
	),
});

export const TaskListParams = Type.Object({});

export const TaskGetParams = Type.Object({
	taskId: Type.String({ description: 'Task id, e.g. "3"' }),
});
