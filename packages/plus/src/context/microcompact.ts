/**
 * Compaction-time micro-compact for pi, adapted from openclaude/src/services/
 * compact/microCompact.ts. Clearing the content of stale tool results is no
 * longer a per-turn or per-idle-gap rewrite: it runs once, as part of a
 * compaction. Only the retained tail survives a compaction verbatim, so
 * clearing its stale results (keeping the newest few) is what actually makes
 * the post-compact context smaller.
 *
 * pi adaptations:
 * - Clearing is a context_edit overlay (durable + replay-safe), CC's exact
 *   "[Old tool result content cleared]" marker.
 * - Image-bearing results are kept: unlike text, an image cannot be recovered
 *   by re-reading a path the model no longer needs. Error results are cleared
 *   like any other result — nothing carries them into the compaction summary,
 *   so their text is dead weight in the next window.
 * - pi's tool names (bash/edit/write/read/grep/find/ls/powershell,
 *   WebSearch/WebFetch from the plus web extension + mcp__*) replace CC's
 *   (Read/Shell/Grep/Glob/WebSearch/WebFetch/Edit/Write).
 * - Selection runs on projected entries, so results after the latest
 *   compaction boundary are the only candidates, and already-cleared results
 *   (marker content) are skipped — repeated compactions never append duplicate
 *   overlays.
 *
 * Env: PI_MICROCOMPACT_KEEP_RECENT — tool results preserved verbatim (default 5).
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry, SessionManager } from "../../../coding-agent/src/core/session-manager.ts";
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "../extensions/web-search/prompt.ts";

export const MICROCOMPACT_CLEARED_MESSAGE = "[Old tool result content cleared]";

/**
 * pi's read-only/output tools whose results are safe to clear (CC's
 * COMPACTABLE_TOOLS / TOOLS_CLEARABLE_RESULTS — CC includes WebSearch and
 * WebFetch, which pi gets from the plus web extension under the same names).
 */
export const MICROCOMPACTABLE_TOOLS = new Set([
	"bash",
	"edit",
	"write",
	"read",
	"grep",
	"find",
	"ls",
	"powershell",
	WEB_SEARCH_TOOL_NAME,
	WEB_FETCH_TOOL_NAME,
]);

const MCP_TOOL_PREFIX = "mcp__";
const DEFAULT_KEEP_RECENT = 5;

export function isMicroCompactableTool(name: string): boolean {
	return MICROCOMPACTABLE_TOOLS.has(name) || name.startsWith(MCP_TOOL_PREFIX);
}

function parsePositiveInt(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isNaN(parsed) || parsed <= 0 ? undefined : parsed;
}

export function getMicroCompactKeepRecent(): number {
	// Floor at 1: CC keeps at least the last result — clearing everything would
	// leave the model with zero working context.
	return Math.max(1, parsePositiveInt(process.env.PI_MICROCOMPACT_KEEP_RECENT) ?? DEFAULT_KEEP_RECENT);
}

/** True when the projected content is exactly the clearing marker. */
function isClearedToolResult(message: AgentMessage): boolean {
	if (message.role !== "toolResult") return false;
	const content = message.content;
	return content.length === 1 && content[0].type === "text" && content[0].text === MICROCOMPACT_CLEARED_MESSAGE;
}

/**
 * Projected compactable tool results not already cleared to the marker, in
 * chronological order. Projection-based so already-cleared results drop out of
 * the candidate list and every micro-compact pass is idempotent — no duplicate
 * context_edit overlays.
 */
function collectCompactableResults(entries: readonly ProjectedSessionEntry[]): { id: string; timestamp: number }[] {
	const compactable: { id: string; timestamp: number }[] = [];
	for (const entry of entries) {
		if (entry.sourceEntry.type !== "message") continue;
		const message = entry.messages.find((m) => m.role === "toolResult" && isMicroCompactableTool(m.toolName));
		if (!message || message.role !== "toolResult") continue;
		if (message.content.some((block) => block.type === "image")) continue;
		if (isClearedToolResult(message)) continue;
		compactable.push({ id: entry.sourceEntry.id, timestamp: message.timestamp });
	}
	return compactable;
}

/**
 * Select source-entry ids of the compactable tool results to clear: everything
 * except the newest keepRecent, mirroring CC's collectCompactableToolIds.
 */
export function selectToolResultsToClear(
	entries: readonly ProjectedSessionEntry[],
	keepRecent: number,
): { clearEntryIds: string[]; keptRecent: number } {
	const compactable = collectCompactableResults(entries);
	const keepIds = new Set(compactable.slice(-Math.max(1, keepRecent)).map((c) => c.id));
	return {
		clearEntryIds: compactable.filter((c) => !keepIds.has(c.id)).map((c) => c.id),
		keptRecent: keepIds.size,
	};
}

/**
 * Clear stale tool results after a compaction: the projection starts at the
 * latest compaction boundary, so only the retained tail is touched. Returns the
 * number of cleared results.
 */
export function applyCompactionMicroCompact(sessionManager: SessionManager): number {
	const selection = selectToolResultsToClear(
		sessionManager.buildSessionProjection().entries,
		getMicroCompactKeepRecent(),
	);
	for (const entryId of selection.clearEntryIds) {
		sessionManager.appendContextEdit(entryId, { content: [{ type: "text", text: MICROCOMPACT_CLEARED_MESSAGE }] });
	}
	return selection.clearEntryIds.length;
}
