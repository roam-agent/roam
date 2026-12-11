/**
 * Tests for registerTasks' tui option — SDK hosts (pi-plus-sdk) render the task
 * list natively via subscribeToTasks, so with { tui: false } the ctrl+shift+t
 * shortcut and the pinned-widget subscription stay unregistered, while the
 * model-facing tools, the prompt hook, and the /tasks command remain. In a
 * non-TUI host /tasks lists the tasks as a notification.
 */

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { registerTasks } from "../../src/extensions/tasks/index.ts";
import { TaskStore } from "../../src/extensions/tasks/store.ts";

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

interface Captured {
	tools: string[];
	commands: string[];
	commandHandlers: Map<string, CommandHandler>;
	shortcuts: string[];
	events: string[];
}

function capture(options?: { tui?: boolean }): Captured {
	const captured: Captured = { tools: [], commands: [], commandHandlers: new Map(), shortcuts: [], events: [] };
	const pi = {
		registerTool: (tool: { name: string }) => captured.tools.push(tool.name),
		registerCommand: (name: string, command: { handler: CommandHandler }) => {
			captured.commands.push(name);
			captured.commandHandlers.set(name, command.handler);
		},
		registerShortcut: (shortcut: string) => captured.shortcuts.push(shortcut),
		on: (event: string) => captured.events.push(event),
		events: { on: () => () => {}, emit: () => {} },
	};
	registerTasks(pi as unknown as ExtensionAPI, options);
	return captured;
}

describe("registerTasks tui option", () => {
	it("registers the TUI surface by default", () => {
		const captured = capture();
		assert.deepEqual(captured.commands, ["tasks"]);
		assert.deepEqual(captured.shortcuts, ["ctrl+shift+t"]);
		assert.ok(captured.events.includes("session_start"));
	});

	it("with tui: false keeps tools, prompt hook, and /tasks but drops shortcut and widget", () => {
		const captured = capture({ tui: false });
		assert.deepEqual(captured.commands, ["tasks"]);
		assert.deepEqual(captured.shortcuts, []);
		assert.ok(!captured.events.includes("session_start"));
		assert.ok(captured.events.includes("before_agent_start"));
		assert.deepEqual(captured.tools, ["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
	});

	describe("/tasks in a non-TUI host", () => {
		// The store's list id is the session id (storeFor), so a unique session
		// id per test isolates the list, as in tasks-cleanup.test.ts.
		let sessionSeq = 0;

		function makeRpcCtx(sessionId: string, notifications: string[]) {
			return {
				mode: "rpc",
				sessionManager: { getSessionId: () => sessionId },
				ui: { notify: (message: string) => notifications.push(message) },
			};
		}

		it("lists the tasks as a notification", async () => {
			const sessionId = `register-${++sessionSeq}-${Date.now()}`;
			const store = TaskStore.forList(sessionId);
			await store.create({ subject: "Scout the code", description: "d", async: true });
			await store.create({ subject: "Implement", description: "d" });

			const captured = capture({ tui: false });
			const handler = captured.commandHandlers.get("tasks");
			assert.ok(handler);
			const notifications: string[] = [];
			await handler("", makeRpcCtx(sessionId, notifications));

			assert.equal(notifications.length, 1);
			assert.match(notifications[0], /#1 \[pending\] Scout the code \[async\]/);
			assert.match(notifications[0], /#2 \[pending\] Implement/);
		});

		it("notifies that the list is empty", async () => {
			const sessionId = `register-${++sessionSeq}-${Date.now()}`;
			const captured = capture({ tui: false });
			const handler = captured.commandHandlers.get("tasks");
			assert.ok(handler);
			const notifications: string[] = [];
			await handler("", makeRpcCtx(sessionId, notifications));
			assert.deepEqual(notifications, ["No tasks."]);
		});
	});
});
