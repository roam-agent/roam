/**
 * task_kill tool (roam).
 *
 * Ends a detached background task the model no longer wants. The steer
 * placeholder (tools/detachable-bash.ts) hands the model that decision: answer
 * the user's message, then either keep working with the command (task_wait),
 * end it here, or leave it running until it finishes. The kill stops the
 * command's process tree (see background-tasks.ts) and drops its completion
 * notification, since an outcome the model ended on purpose is not news.
 */

import { Type } from "typebox";
import { defineTool } from "../../../../../coding-agent/src/core/extensions/types.ts";
import type { BackgroundTaskRegistry } from "../background-tasks.ts";

const taskKillSchema = Type.Object({
	task_id: Type.Number({ description: "Task id returned by a detached bash call" }),
});

interface TaskKillDetails {
	taskId: number;
	status: "killed" | "already-finished";
	exitCode?: number;
}

export function createTaskKillToolDefinition(registry: BackgroundTaskRegistry) {
	return defineTool({
		name: "task_kill",
		label: "task kill",
		description:
			"End a detached background bash task you no longer need, e.g. when a steering message replaced the job it was running for. Kills the command and its child processes; its output is not delivered afterwards.",
		promptSnippet: "end a detached background task you no longer need",
		parameters: taskKillSchema,
		async execute(_toolCallId, { task_id }) {
			const result = registry.killTask(task_id);
			switch (result.kind) {
				case "unknown-task":
					throw new Error(`Unknown background task ${task_id}.`);
				case "already-finished":
					return {
						content: [
							{
								type: "text" as const,
								text: `Background task ${task_id} ("${result.command}") had already finished (${result.outcome.status}); nothing to kill.`,
							},
						],
						details: {
							taskId: task_id,
							status: "already-finished",
							exitCode: result.outcome.exitCode,
						} as TaskKillDetails,
					};
				case "killed":
					return {
						content: [
							{
								type: "text" as const,
								text: `Background task ${task_id} ("${result.command}") was killed: the command and its child processes are stopped and its output will not be delivered.`,
							},
						],
						details: { taskId: task_id, status: "killed" } as TaskKillDetails,
					};
			}
		},
	});
}
