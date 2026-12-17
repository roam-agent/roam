/**
 * Tests for the hang watch around every tool
 * (plus/src/coding-agent/core/tools/watched-tool.ts): a completed call passes
 * its result through unchanged, a call the watchdog detaches resolves early
 * with a placeholder naming the tool and its arguments, its result is then
 * delivered as a completion message, a failure before any detach is forwarded,
 * and the loadout wrap covers the current and every later tool set while
 * leaving the self-detaching tools alone.
 */

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import {
	BackgroundTaskRegistry,
	WATCHED_CALL_FINISHED_CUSTOM_TYPE,
} from "../../src/coding-agent/core/background-tasks.ts";
import { type WatchedTool, watchTool, watchToolLoadout } from "../../src/coding-agent/core/tools/watched-tool.ts";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function fakeTool(name: string, execute: WatchedTool["execute"]): WatchedTool {
	return { name, label: name, description: `${name} tool`, parameters: {}, execute };
}

function textResult(text: string): AgentToolResult<string> {
	return { content: [{ type: "text", text }], details: text };
}

describe("watchTool", () => {
	it("passes a completed result through unchanged", async () => {
		const registry = new BackgroundTaskRegistry();
		const result = textResult("sub-agent output");
		const tool = watchTool(
			fakeTool("subagent", async () => result),
			registry,
		);

		await expect(tool.execute("call-1", {})).resolves.toBe(result);
		expect(registry.blockingCalls()).toEqual([]);
	});

	it("resolves early with a placeholder when the watchdog detaches the call", async () => {
		const registry = new BackgroundTaskRegistry();
		const hanging = deferred<AgentToolResult<unknown>>();
		const tool = watchTool(
			fakeTool("subagent", () => hanging.promise),
			registry,
		);

		const executing = tool.execute("call-1", { description: "scan the repo" });
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 603_000);

		const result = await executing;
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain('Tool call "subagent" blocked the turn for 10m 3s');
		expect(text).toContain('{"description":"scan the repo"}');
		expect(text).toContain("Nothing was cancelled");
		// Nothing was cancelled: the call is still running.
		expect(registry.blockingCalls()).toEqual([]);
	});

	it("forwards the tool's own result instead of the placeholder when it settles first", async () => {
		const registry = new BackgroundTaskRegistry();
		const result = textResult("sub-agent output");
		const tool = watchTool(
			fakeTool("subagent", async () => result),
			registry,
		);

		const executing = tool.execute("call-1", {});
		// The call finished before the watchdog looked at it.
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 603_000);

		await expect(executing).resolves.toBe(result);
	});

	it("delivers the late result as a completion message", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		const hanging = deferred<AgentToolResult<unknown>>();
		const tool = watchTool(
			fakeTool("subagent", () => hanging.promise),
			registry,
		);

		const executing = tool.execute("call-1", {});
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 603_000);
		await executing;

		hanging.resolve(textResult("sub-agent output"));
		await flush();

		expect(notifier).toHaveBeenCalledWith({
			customType: WATCHED_CALL_FINISHED_CUSTOM_TYPE,
			content: 'Tool call "subagent", detached earlier as possibly hung, returned:\n\nsub-agent output',
		});
	});

	it("forwards a failure that happens before any detach", async () => {
		const registry = new BackgroundTaskRegistry();
		const failing = fakeTool("subagent", async () => {
			throw new Error("provider exploded");
		});

		await expect(watchTool(failing, registry).execute("call-1", {})).rejects.toThrow("provider exploded");
		expect(registry.blockingCalls()).toEqual([]);
	});

	it("delivers a failure of a detached call as a completion message", async () => {
		const registry = new BackgroundTaskRegistry();
		const notifier = vi.fn();
		registry.setNotifier(notifier);
		let fail!: (error: Error) => void;
		const hanging = new Promise<AgentToolResult<unknown>>((_resolve, reject) => {
			fail = reject;
		});
		const tool = watchTool(
			fakeTool("subagent", () => hanging),
			registry,
		);

		const executing = tool.execute("call-1", {});
		const blocking = registry.blockingCalls()[0];
		registry.detachBlockedCall(blocking, blocking.startedAt + 603_000);
		await executing;

		fail(new Error("provider exploded"));
		await flush();

		expect(notifier).toHaveBeenCalledWith({
			customType: WATCHED_CALL_FINISHED_CUSTOM_TYPE,
			content: 'Tool call "subagent", detached earlier as possibly hung, failed: provider exploded',
		});
	});
});

describe("watchToolLoadout", () => {
	const loadoutHost = (tools: AgentTool[]): { state: { tools: AgentTool[] } } => ({ state: { tools } });

	it("watches the current loadout and every later one", async () => {
		const registry = new BackgroundTaskRegistry();
		const host = loadoutHost([fakeTool("subagent", () => new Promise(() => {}))]);

		watchToolLoadout(host, registry);
		expect(registry.blockingCalls()).toEqual([]);
		void host.state.tools[0]?.execute("call-1", {});
		expect(registry.blockingCalls().map((call) => call.toolCallId)).toEqual(["call-1"]);

		// A later loadout (MCP tools, tool_search) is watched as well.
		host.state.tools = [fakeTool("mcp_call", () => new Promise(() => {}))];
		void host.state.tools[0]?.execute("call-2", {});
		expect(registry.blockingCalls().map((call) => call.toolCallId)).toEqual(["call-1", "call-2"]);
	});

	it("does not wrap the self-detaching tools or an already wrapped tool", () => {
		const registry = new BackgroundTaskRegistry();
		const bash = fakeTool("bash", () => new Promise(() => {}));
		const taskWait = fakeTool("task_wait", () => new Promise(() => {}));
		const subagent = fakeTool("subagent", () => new Promise(() => {}));
		const host = loadoutHost([bash, taskWait, subagent]);

		watchToolLoadout(host, registry);

		expect(host.state.tools[0]).toBe(bash);
		expect(host.state.tools[1]).toBe(taskWait);
		expect(host.state.tools[2]).not.toBe(subagent);

		// Reassigning the same set must not wrap twice: one call, one record.
		const once = host.state.tools;
		host.state.tools = once;
		expect(host.state.tools[0]).toBe(bash);
		expect(host.state.tools[2]).toBe(once[2]);
		host.state.tools[2]?.execute("call-1", {});
		expect(registry.blockingCalls()).toHaveLength(1);
	});
});
