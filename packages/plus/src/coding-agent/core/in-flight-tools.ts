/**
 * In-flight tool tracking for steer-detach (roam).
 *
 * When a steering message arrives mid-run while detachable tools (the roam
 * bash wrapper, task_wait — see background-tasks.ts) are executing, the
 * AgentSession wrapper resolves each in-flight execution early with a
 * placeholder result so the turn ends now and the queued steering message is
 * delivered at the immediate inter-turn boundary instead of waiting out the
 * remaining runtime of a long command. A steer never aborts anything.
 *
 * This module provides the tracking half of that decision: which tool calls
 * are currently in flight. The session consults it on every steer submit —
 * detach fires only when EVERY in-flight tool call is registered as
 * detachable with the BackgroundTaskRegistry; any other tool in flight (an
 * edit mid-write) keeps upstream behavior: injection at the next inter-turn
 * boundary. Selective detach is impossible because the run's AbortSignal is
 * shared by all in-flight executions.
 *
 * Tool-start/end events fire in order for sequential execution, but may
 * interleave for parallel tool calls, so membership is tracked as a set.
 */

import type { AgentEvent } from "../../../../agent/src/types.ts";

/** Tracks which tool calls are currently executing, by toolCallId. */
export class InFlightToolTracker {
	private readonly inFlight = new Set<string>();

	/** Feed every agent event; tracks tool starts/ends and clears at run end. */
	handleEvent(event: AgentEvent): void {
		if (event.type === "tool_execution_start") {
			this.toolStarted(event.toolCallId);
		} else if (event.type === "tool_execution_end") {
			this.toolEnded(event.toolCallId);
		} else if (event.type === "agent_end") {
			this.clear();
		}
	}

	toolStarted(toolCallId: string): void {
		this.inFlight.add(toolCallId);
	}

	toolEnded(toolCallId: string): void {
		this.inFlight.delete(toolCallId);
	}

	/** In-flight tool call ids; empty when the model is streaming or idle. */
	inFlightToolCallIds(): ReadonlySet<string> {
		return this.inFlight;
	}

	/** Forget all in-flight tools (run ended; a steer now follows the normal path). */
	clear(): void {
		this.inFlight.clear();
	}
}
