/**
 * Tool hang watchdog (roam).
 *
 * No tool has a default timeout: a bash command that never exits (a script
 * waiting on a window that never opens, a network wait, a prompt for input),
 * an MCP call waiting on a dead peer, a sub-agent that never returns — each
 * blocks the turn indefinitely, the model cannot act, and only a user steer
 * ends the wait. The watchdog bounds that for every tool: once a call has
 * blocked for HANG_WATCHDOG_THRESHOLD_MS it is detached like a steer, which
 * resolves the tool call early and hands the model a placeholder describing
 * what the call has been doing. Nothing is cancelled — the work keeps running
 * (a bash command as a background task, any other call to completion, whose
 * result is then delivered) — and the model decides whether it is hung.
 */

import type { BackgroundTaskRegistry } from "./background-tasks.ts";

/** How long a call may block the turn before it is detached for a hang check. */
export const HANG_WATCHDOG_THRESHOLD_MS = 10 * 60_000;

/** Scan period: an overdue call is detached up to this much after the threshold. */
const SCAN_INTERVAL_MS = 30_000;

/**
 * Formats the elapsed-time evidence for a detach placeholder: "45s", "10m 3s",
 * "2h 5m". Shared by both wrappers, which report how long a call blocked.
 */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export class ToolHangWatchdog {
	private readonly registry: BackgroundTaskRegistry;
	private readonly thresholdMs: number;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(registry: BackgroundTaskRegistry, thresholdMs: number = HANG_WATCHDOG_THRESHOLD_MS) {
		this.registry = registry;
		this.thresholdMs = thresholdMs;
	}

	/** Starts the scan loop; a second call is a no-op. */
	start(): void {
		if (this.timer !== undefined) {
			return;
		}
		this.timer = setInterval(() => this.check(Date.now()), SCAN_INTERVAL_MS);
		// A pending watchdog must never keep the process alive on its own.
		this.timer.unref();
	}

	/** Stops the scan loop. */
	stop(): void {
		if (this.timer === undefined) {
			return;
		}
		clearInterval(this.timer);
		this.timer = undefined;
	}

	/**
	 * Detaches every still-blocking call that has run past the threshold. A
	 * background task is handed the elapsed time and how long its output has
	 * been silent; any other call only reports how long it has blocked.
	 */
	check(now: number): void {
		for (const call of this.registry.blockingCalls()) {
			if (now - call.startedAt < this.thresholdMs) {
				continue;
			}
			this.registry.detachBlockedCall(call, now);
		}
	}
}
