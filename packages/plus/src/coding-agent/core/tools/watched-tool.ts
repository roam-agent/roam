/**
 * Hang watch for every tool that keeps no background task (roam).
 *
 * The bash wrapper (tools/detachable-bash.ts) and task_wait resolve their own
 * detach race: they own a task record, an output-liveness signal, and a
 * completion notification. Every other tool — a sub-agent, an MCP call, an
 * edit, a web fetch — is wrapped here by the session, at the one point every
 * tool passes through (watchToolLoadout, applied by AgentSession). The wrap
 * repeats the same contract: when the hang watchdog (hang-watchdog.ts) decides
 * a call has blocked the turn past its threshold, the tool call resolves early
 * with a placeholder so the model gets control back and can judge whether the
 * call is hung, while the underlying call keeps running — nothing is aborted.
 *
 * A wrapped call has no task id: it cannot be waited on, and `task_wait` does
 * not know it. Its result is not lost either — it is delivered as a completion
 * message (WATCHED_CALL_FINISHED_CUSTOM_TYPE) when the call finally returns.
 */

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { BackgroundTaskRegistry } from "../background-tasks.ts";
import { formatDuration } from "../hang-watchdog.ts";

export type WatchedTool = AgentTool<object, unknown>;

/** Arguments are shown once, one line, so a placeholder stays readable. */
const ARGUMENT_CHARS = 160;

/** Late results are delivered whole unless they are large; then they are cut. */
const LATE_RESULT_CHARS = 4000;

function describeArguments(params: unknown): string {
	const json = JSON.stringify(params) ?? "";
	const oneLine = json.replace(/\s+/g, " ");
	return oneLine.length <= ARGUMENT_CHARS ? oneLine : `${oneLine.slice(0, ARGUMENT_CHARS)}...`;
}

/**
 * The message delivered if the call returns after its placeholder went to the
 * model: the model has moved on, so the text has to say where the output came
 * from before the output itself.
 */
function describeLateResult(toolName: string, result: AgentToolResult<unknown>): string {
	const text = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
	const header = `Tool call "${toolName}", detached earlier as possibly hung, returned:`;
	if (text.length === 0) {
		return header;
	}
	if (text.length <= LATE_RESULT_CHARS) {
		return `${header}\n\n${text}`;
	}
	return `${header}\n\n${text.slice(0, LATE_RESULT_CHARS)}\n[truncated ${text.length - LATE_RESULT_CHARS} characters]`;
}

function describeLateFailure(toolName: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return `Tool call "${toolName}", detached earlier as possibly hung, failed: ${message}`;
}

/**
 * Placeholder for a call the hang watchdog detached. It has no process to
 * inspect and no task to wait on, so the model is told what happened, that the
 * result still arrives, and what to check before repeating the work.
 */
function hangPlaceholderText(toolName: string, params: unknown, elapsedMs: number): string {
	return (
		`Tool call "${toolName}" blocked the turn for ${formatDuration(elapsedMs)} and was detached before it returned: it may be hung.\n` +
		`- Arguments: ${describeArguments(params)}\n` +
		"- Nothing was cancelled: the call may still be running, and its result is delivered as a message when it returns.\n" +
		"- Its effects are unknown: check what it would have changed (files, git status, processes, remote jobs) before retrying, so the work is not done twice.\n" +
		"- A call that blocks this long usually waits on a child process or a network peer: check the other side first with ps -Ao pid,etime,time,pcpu,stat,command | grep <a stable fragment of the command or its server>.\n" +
		"- Continue without it if you do not need the result. If it blocks the same way when retried, tell the user it is hung."
	);
}

/**
 * Wrap one tool so the hang watchdog can resolve its call early. Everything
 * else about the tool — parameters, labels, renderers, execution mode — is
 * forwarded untouched.
 */
export function watchTool(tool: WatchedTool, registry: BackgroundTaskRegistry): WatchedTool {
	return {
		...tool,
		async execute(toolCallId, params, signal, onUpdate) {
			const running = tool.execute(toolCallId, params, signal, onUpdate);
			const done = running.then(
				(result) => describeLateResult(tool.name, result),
				(error: unknown) => describeLateFailure(tool.name, error),
			);
			const call = registry.watchCall(toolCallId, tool.name, done);
			// Both outcomes of `running` are handled inside the race, so a failed
			// call still reaches settle() and stops the watch.
			const winner = await Promise.race([
				running.then(
					(result) => ({ kind: "completed" as const, result }),
					(error: unknown) => ({ kind: "failed" as const, error }),
				),
				call.detached.then((detach) => ({ kind: "detached" as const, detach })),
			]);
			call.settle();
			if (winner.kind === "detached") {
				return {
					content: [{ type: "text", text: hangPlaceholderText(tool.name, params, winner.detach.elapsedMs) }],
					details: undefined,
				};
			}
			if (winner.kind === "failed") {
				throw winner.error;
			}
			return winner.result;
		},
	};
}

/** The little of an agent the loadout wrap touches: the tool set it executes. */
type ToolLoadoutHost = { state: { tools: AgentTool[] } };

/** Tools that own their detach race and must not be wrapped a second time. */
const SELF_DETACHING_TOOL_NAMES = new Set(["bash", "task_wait"]);

/**
 * Makes every tool the session declares watched — now, and for every later
 * loadout.
 *
 * The wrap has to happen where tools reach the agent, and upstream assigns
 * `agent.state.tools` from a private method that no public hook follows. A
 * field accessor on the state object is the one place that sees every
 * assignment (the initial loadout, setActiveToolsByName, MCP tools registered
 * mid-run, tool_search loading deferred tools) without reaching into a private
 * method. It replaces the state's own `tools` accessor and keeps its contract:
 * an assignment stores a new array (`map` over the given tools), not the given
 * one. Tools executed through `ctx.executeTool()` bypass the wrap; they run
 * inside a watched tool call of their own.
 */
export function watchToolLoadout(agent: ToolLoadoutHost, registry: BackgroundTaskRegistry): void {
	// Wrapped copies are marked as well, so an already-wrapped set is passed
	// through unchanged instead of being wrapped twice per loadout.
	const wrapped = new WeakSet<AgentTool>();
	const wrapAll = (tools: AgentTool[]): AgentTool[] =>
		tools.map((tool) => {
			if (wrapped.has(tool) || SELF_DETACHING_TOOL_NAMES.has(tool.name)) {
				return tool;
			}
			const copy = watchTool(tool, registry);
			wrapped.add(tool);
			wrapped.add(copy);
			return copy;
		});
	let tools = wrapAll(agent.state.tools);
	Object.defineProperty(agent.state, "tools", {
		configurable: true,
		enumerable: true,
		get: () => tools,
		set: (next: AgentTool[]) => {
			tools = wrapAll(next);
		},
	});
}
