/**
 * roam-context-guard: openclaude-inspired context defense layers that pi's
 * extension API can express without touching upstream:
 *
 * - message_end, per-message detection: token usage is refreshed and checked
 *   after every thinking/response (assistant message end), every tool execution
 *   (toolResult end), and every user/custom message end — not only after each
 *   response boundary. The message-count force trigger fires ctx.compact()
 *   mid-run (a run-scoped flag keeps the rest of the batch and the following
 *   turn_end from re-firing it); the session wrapper then resumes the aborted
 *   run (see src/compaction/resume.ts). The threshold trigger does the same: an
 *   over-threshold message fires ctx.compact() immediately, using the
 *   usage-anchored estimate the footer shows — waiting for upstream's per-turn
 *   check would stall because that check discards the usage anchor whenever a
 *   context_edit follows it, and this extension's own pressure micro-compact
 *   emits context_edits at nearly every turn_end, leaving upstream's chars/4
 *   fallback (over marker-carrying projections) as the only in-run estimate.
 *   The crossing is also marked so turn_end pruning still runs when compaction
 *   could not fire (no model) or failed to shrink the projection.
 * - turn_end, message-count force trigger (CC's 'message-count' reason): when the
 *   projected active message count exceeds PI_MAX_ACTIVE_MESSAGES (default 1000),
 *   force compaction regardless of the token threshold. Bypasses
 *   PI_DISABLE_AUTO_COMPACT, matching CC; PI_DISABLE_COMPACT still wins.
 * - turn_end, pressure micro-compact (CC's time-based micro-compact applied to
 *   token pressure instead of an idle gap): once the projected request reaches
 *   PI_MICROCOMPACT_PRESSURE_PCT percent (default 60) of the auto-compact
 *   threshold, stale compactable tool results are replaced with CC's
 *   "[Old tool result content cleared]" marker via context_edit drafts
 *   (see plus/src/context/microcompact.ts). Runs before pruning — clearing
 *   the biggest payloads is free and may keep the projection under the full
 *   threshold, so pruning (and compaction) is not reached.
 * - turn_end, relevance pruning (CC's pre-compact prune in autoCompact.ts): when
 *   the projected request reaches the auto-compact threshold (or a message
 *   crossed it earlier this run), omit low-relevance old text entries via
 *   context_edit drafts, so the next request — and any compaction it triggers —
 *   works on a smaller projection (see plus/src/context/pruning.ts).
 *   Prune drafts can only be returned from boundary events, so they are still
 *   emitted at turn_end even though detection runs per message.
 * - session_start, resume compact suggestion (CC's resumeCompactPrompt.ts): offer
 *   to compact immediately when a resumed session is already >= 70% of the
 *   auto-compact threshold. TUI-only, like CC's interactive-only prompt.
 *
 * Idle (time-based) micro-compact lives separately in the AgentSession
 * subclass constructor (see plus/src/context/microcompact.ts); this extension
 * owns the pressure-triggered variant.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "../../../../coding-agent/src/core/extensions/types.ts";
import {
	type DetectionModel,
	getAutoCompactThreshold,
	getCurrentModel,
	isAutoCompactBreakerTripped,
	isAutoCompactDisabled,
	isCompactDisabled,
} from "../../context/detection.ts";
import { estimateContextTokensPlus } from "../../context/estimate.ts";
import {
	getMicroCompactKeepRecent,
	getMicroCompactPressurePct,
	selectToolResultsToClearUnderPressure,
	TIME_BASED_MC_CLEARED_MESSAGE,
} from "../../context/microcompact.ts";
import { getPruneTailTurns, selectPruneTargets } from "../../context/pruning.ts";

const DEFAULT_MAX_ACTIVE_MESSAGES = 1000;
const RESUME_COMPACT_THRESHOLD_FRACTION = 0.7;
const RESUME_PROMPT_TIMEOUT_MS = 30_000;

/**
 * Hard cap on projected active (non-system) messages, CC's
 * DEFAULT_MAX_ACTIVE_MESSAGES_HARD_CAP. Undefined disables the trigger
 * (PI_MAX_ACTIVE_MESSAGES=0 or unparseable).
 */
function getMaxActiveMessagesLimit(): number | undefined {
	const raw = process.env.PI_MAX_ACTIVE_MESSAGES;
	if (raw === undefined || raw === "") return DEFAULT_MAX_ACTIVE_MESSAGES;
	const parsed = Number.parseInt(raw, 10);
	return Number.isNaN(parsed) || parsed <= 0 ? undefined : parsed;
}

/** True when the session has prior content: explicit resume/fork, or CLI -r/-c
 *  (reported as "startup"; non-empty branch is the sdk.ts heuristic). */
function isResumedSession(reason: string, hasEntries: boolean): boolean {
	return reason === "resume" || reason === "fork" || (reason === "startup" && hasEntries);
}

/** Active (non-system) message count vs. the PI_MAX_ACTIVE_MESSAGES hard cap. */
function isOverActiveMessageLimit(messages: readonly AgentMessage[], limit: number): boolean {
	return messages.filter((message) => message.role !== "system").length > limit;
}

/** Whether the estimated request has reached the CC auto-compact threshold. */
function exceedsAutoCompactThreshold(messages: readonly AgentMessage[], model: DetectionModel): boolean {
	return estimateContextTokensPlus(messages).tokens >= getAutoCompactThreshold(model);
}

export function registerContextGuard(pi: ExtensionAPI): void {
	// Run-scoped detection state, reset when a run starts or settles:
	// - forceCompactionFired: a force trigger (message-count or threshold)
	//   already called ctx.compact() mid-run; later messages and the turn_end
	//   of the interrupted run must not request compaction again.
	// - thresholdCrossedMidRun: a message already pushed the estimate to the
	//   auto-compact threshold; turn_end prunes even if its own estimate dips
	//   below (e.g. concurrent context edits or a compaction that shrank the
	//   branch), so a per-message crossing is never lost between boundaries.
	let forceCompactionFired = false;
	let thresholdCrossedMidRun = false;

	const resetRunState = (): void => {
		forceCompactionFired = false;
		thresholdCrossedMidRun = false;
	};

	pi.on("agent_start", () => resetRunState());
	pi.on("agent_settled", () => resetRunState());

	// Detect and refresh token usage after each thinking/response, tool
	// execution, and user/custom message — every message_end, not only the turn
	// boundary. At message_end the just-finished message is not persisted yet
	// (AgentSession appends it after dispatching the event), so it is folded
	// into the projection explicitly.
	pi.on("message_end", (event, ctx) => {
		if (isCompactDisabled()) return;

		const projection = ctx.sessionManager.buildSessionProjection();
		const messages: readonly AgentMessage[] = [...projection.messages, event.message];

		// 1. Message-count force trigger: fire compaction immediately, without
		//    waiting for the rest of the batch or the turn boundary.
		const limit = getMaxActiveMessagesLimit();
		if (!forceCompactionFired && limit !== undefined && isOverActiveMessageLimit(messages, limit)) {
			forceCompactionFired = true;
			ctx.compact();
			return;
		}

		// 2. Threshold trigger: fire compaction immediately, mid-run — the same
		//    pattern as the message-count trigger above and Claude Code's
		//    auto-compact. The estimate here is usage-anchored (the number the
		//    footer shows); deferring to upstream's per-turn check stalls in
		//    tool-heavy sessions, because that check discards the usage anchor
		//    whenever a context_edit follows it and this extension's pressure
		//    micro-compact appends context_edits at nearly every turn_end, so
		//    upstream's chars/4 fallback over marker-carrying projections is
		//    the only in-run estimate until the run ends. The crossing is still
		//    marked so turn_end pruning runs when compaction could not fire (no
		//    model) or failed to shrink the projection.
		if (isAutoCompactDisabled() || isAutoCompactBreakerTripped() || forceCompactionFired) return;
		const model = getCurrentModel() ?? ctx.model;
		if (!model) return; // no window math possible; upstream's reserve-based fallback applies
		if (exceedsAutoCompactThreshold(messages, model)) {
			thresholdCrossedMidRun = true;
			forceCompactionFired = true;
			ctx.compact();
		}
	});

	pi.on("turn_end", (event, ctx) => {
		if (isCompactDisabled()) return;

		// Boundary handlers share one proposal: `event.entries` holds the drafts earlier
		// handlers proposed (the task queue's continuation message, for one). Returning a
		// bare `entries` array would replace that proposal, so every return below spreads
		// the prior drafts first — dropping them silently loses the continuation.
		const priorEntries = event.entries ?? [];

		const projection = ctx.sessionManager.buildSessionProjection();

		// 1. Message-count force trigger (skipped when the per-tool detection
		// already fired it for this run).
		const limit = getMaxActiveMessagesLimit();
		if (!forceCompactionFired && limit !== undefined && isOverActiveMessageLimit(projection.messages, limit)) {
			ctx.compact();
			return;
		}

		// 2. Pressure micro-compact and 3. relevance pruning share the threshold math.
		if (isAutoCompactDisabled() || isAutoCompactBreakerTripped()) return;
		const model = getCurrentModel() ?? ctx.model;
		if (!model) return; // no window math possible; upstream's reserve-based fallback applies
		const threshold = getAutoCompactThreshold(model);
		const { tokens } = estimateContextTokensPlus(projection.messages);

		// 2. Pressure micro-compact: clear stale compactable tool results once the
		// projection reaches a fraction of the auto-compact threshold. Cheapest
		// lever per token freed (no LLM call) and idempotent — the projection
		// skips results already carrying the marker, so later pressure turns do
		// nothing until new results age out. Returns before pruning: if clearing
		// alone dips the next projection below the full threshold, pruning (and
		// compaction) never fires this run.
		const pressurePct = getMicroCompactPressurePct();
		if (pressurePct > 0 && tokens >= Math.floor((threshold * pressurePct) / 100)) {
			const clearIds = selectToolResultsToClearUnderPressure(projection.entries, getMicroCompactKeepRecent());
			if (clearIds.length > 0) {
				return {
					entries: [
						...priorEntries,
						...clearIds.map((targetId) => ({
							type: "context_edit" as const,
							targetId,
							replacement: { content: [{ type: "text" as const, text: TIME_BASED_MC_CLEARED_MESSAGE }] },
						})),
					],
				};
			}
		}

		// 3. Relevance pruning at the auto-compact threshold (or when a message
		// crossed it earlier this run).
		if (tokens < threshold && !thresholdCrossedMidRun) return;
		thresholdCrossedMidRun = false;
		const targets = selectPruneTargets(projection.entries, tokens, threshold, getPruneTailTurns(), Date.now());
		if (targets.length === 0) return;
		return {
			entries: [
				...priorEntries,
				...targets.map((targetId) => ({ type: "context_edit" as const, targetId, replacement: null })),
			],
		};
	});

	pi.on("session_start", async (event, ctx) => {
		if (!isResumedSession(event.reason, ctx.sessionManager.getBranch().length > 0)) return;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		if (isAutoCompactDisabled() || isAutoCompactBreakerTripped()) return;
		const model = getCurrentModel() ?? ctx.model;
		if (!model) return;
		const threshold = getAutoCompactThreshold(model);
		const usage = ctx.getContextUsage();
		const tokens = usage?.tokens ?? 0;
		if (tokens < threshold * RESUME_COMPACT_THRESHOLD_FRACTION) return;

		const percent = usage?.percent ?? Math.max(0, Math.round((tokens / model.contextWindow) * 100));
		const yes = await ctx.ui.confirm(`Context is ${percent}% full`, "Compact now before continuing?", {
			timeout: RESUME_PROMPT_TIMEOUT_MS,
		});
		if (yes) {
			// compact() synchronously emits compaction_start, but the TUI only
			// renders it once it has subscribed to session events — and that
			// subscription happens after extension binding, i.e. after this
			// handler returns. Defer to the next macrotask (microtasks — the
			// rest of startup, including the subscription — always drain first)
			// so the "Compacting context..." indicator actually shows.
			setTimeout(() => {
				ctx.compact();
			}, 0);
		}
	});
}
