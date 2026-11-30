/**
 * Tests for the roam steer() override and its steering machinery
 * (plus/src/coding-agent/core/in-flight-tools.ts and the AgentSession override
 * in plus/src/coding-agent/core/agent-session.ts):
 * - InFlightToolTracker: which tool calls are currently executing.
 * - steer() defers slash commands naming a registered extension command to
 *   the settle boundary instead of throwing mid-run.
 * - detachInFlightToolsForSteer detaches the in-flight set only when every
 *   in-flight tool call is registered detachable with the task registry.
 *
 * Upstream stays pristine, so the steer tests exercise the override against
 * structural fakes of the state it reads — the same access pattern the
 * getSlashCommands tests use.
 */

import { describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/coding-agent/core/agent-session.ts";
import { InFlightToolTracker } from "../../src/coding-agent/core/in-flight-tools.ts";

describe("InFlightToolTracker", () => {
	it("starts with an empty flight set", () => {
		expect(new InFlightToolTracker().inFlightToolCallIds().size).toBe(0);
	});

	it("tracks started and ended tool calls", () => {
		const tracker = new InFlightToolTracker();
		tracker.toolStarted("call-1");
		tracker.toolStarted("call-2");
		expect([...tracker.inFlightToolCallIds()].sort()).toEqual(["call-1", "call-2"]);
		tracker.toolEnded("call-1");
		expect([...tracker.inFlightToolCallIds()]).toEqual(["call-2"]);
	});

	it("clears the flight set", () => {
		const tracker = new InFlightToolTracker();
		tracker.toolStarted("call-1");
		tracker.clear();
		expect(tracker.inFlightToolCallIds().size).toBe(0);
	});
});

interface DetachSteerHost {
	isStreaming: boolean;
	inFlightTools: InFlightToolTracker;
	taskRegistry: { isDetachable: (toolCallId: string) => boolean; detachAll: () => void };
	deferredSteerCommands: string[];
	findExtensionCommand: (text: string) => unknown;
	_tryExecuteExtensionCommand: (text: string) => Promise<void>;
}

function makeHost(overrides: Partial<DetachSteerHost> = {}): DetachSteerHost {
	return {
		isStreaming: true,
		inFlightTools: new InFlightToolTracker(),
		taskRegistry: { isDetachable: () => true, detachAll: vi.fn() },
		deferredSteerCommands: [],
		findExtensionCommand: () => undefined,
		_tryExecuteExtensionCommand: vi.fn(async () => {}),
		...overrides,
	};
}

const steerMethod = AgentSession.prototype.steer as unknown as (this: DetachSteerHost, text: string) => Promise<string>;

const detachMethod = (AgentSession.prototype as unknown as { detachInFlightToolsForSteer(this: DetachSteerHost): void })
	.detachInFlightToolsForSteer;

const runDeferredMethod = (
	AgentSession.prototype as unknown as { runDeferredSteerCommands(this: DetachSteerHost): Promise<void> }
).runDeferredSteerCommands;

describe("AgentSession.steer override", () => {
	it("defers a slash command naming a registered extension command while streaming", async () => {
		const host = makeHost({ findExtensionCommand: () => ({ name: "testcmd" }) });
		await expect(steerMethod.call(host, "/testcmd hello")).resolves.toBe("queued");
		expect(host.deferredSteerCommands).toEqual(["/testcmd hello"]);
	});

	it("executes deferred slash commands at the settle boundary in order", async () => {
		const executed: string[] = [];
		const host = makeHost({
			_tryExecuteExtensionCommand: async (text: string) => {
				executed.push(text);
			},
		});
		host.deferredSteerCommands.push("/one", "/two");
		await runDeferredMethod.call(host);
		expect(executed).toEqual(["/one", "/two"]);
		expect(host.deferredSteerCommands).toEqual([]);
	});
});

describe("AgentSession.detachInFlightToolsForSteer", () => {
	it("detaches when every in-flight tool call is detachable", () => {
		const host = makeHost();
		host.inFlightTools.toolStarted("call-1");
		host.inFlightTools.toolStarted("call-2");
		detachMethod.call(host);
		expect(host.taskRegistry.detachAll).toHaveBeenCalledTimes(1);
	});

	it("does not detach when a non-detachable tool is in flight", () => {
		const host = makeHost({
			taskRegistry: { isDetachable: (id) => id !== "call-2", detachAll: vi.fn() },
		});
		host.inFlightTools.toolStarted("call-1");
		host.inFlightTools.toolStarted("call-2");
		detachMethod.call(host);
		expect(host.taskRegistry.detachAll).not.toHaveBeenCalled();
	});

	it("does not detach while only the model is streaming (no tools in flight)", () => {
		const host = makeHost();
		detachMethod.call(host);
		expect(host.taskRegistry.detachAll).not.toHaveBeenCalled();
	});

	it("does not detach when not streaming", () => {
		const host = makeHost({ isStreaming: false });
		host.inFlightTools.toolStarted("call-1");
		detachMethod.call(host);
		expect(host.taskRegistry.detachAll).not.toHaveBeenCalled();
	});
});
