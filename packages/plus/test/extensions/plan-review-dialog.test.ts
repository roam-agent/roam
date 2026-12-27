/**
 * Tests for the ExitPlanMode review flow: hosts with a dedicated plan-review
 * dialog (roam-desktop) get Claude Code style approve-and-run choices —
 * approve & auto-accept edits, approve & bypass permissions — each leaving
 * plan mode in that permission mode, plus stay. The interactive TUI appends
 * the plan to the transcript and prompts inline in the editor slot. Hosts
 * without either keep the plain-text select fallback (same canonical choices).
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "vitest";
import { createEventBus } from "../../../coding-agent/src/core/event-bus.ts";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	InputEvent,
	RegisteredCommand,
	ToolDefinition,
} from "../../../coding-agent/src/core/extensions/types.ts";
import { sharedPermissionState } from "../../src/extensions/permissions/index.ts";
import { type PlanReviewDialogChoice, registerPlan } from "../../src/extensions/plan/index.ts";
import { planLinkFor, publishPlanLink } from "../../src/extensions/plan/link.ts";

/** Plan gate state of the runtime link the harness publishes for the shared holder. */
const planState = planLinkFor(sharedPermissionState).planState;

interface Harness {
	input: (text: string) => unknown;
	runCommand: (name: string, args: string, overrides?: Record<string, unknown>) => Promise<void>;
	exitPlanMode: (ctx?: { ui?: unknown } & Record<string, unknown>) => Promise<{ text: string; terminate?: boolean }>;
	notifications: string[];
	selectCalls: string[];
	planReviewCalls: string[];
	/** Entries appended to the transcript (customType + data). */
	appendedEntries: Array<{ customType: string; data: unknown }>;
	/** Options of every inline custom UI request. */
	customOptions: Array<{ overlay?: boolean }>;
	/** The base UI context, for tests that emulate a host without planReview. */
	ui: Record<string, unknown>;
	/** Resolved value for the next planReview dialog. */
	nextPlanReview: PlanReviewDialogChoice | undefined;
	/** Resolved value for the next inline custom prompt (TUI). */
	nextCustomPick: PlanReviewDialogChoice | undefined;
}

function harness(): Harness {
	sharedPermissionState.mode = "bypass";
	planState.enabled = false;
	planState.planFilePath = undefined;
	const notifications: string[] = [];
	const selectCalls: string[] = [];
	const planReviewCalls: string[] = [];
	const appendedEntries: Array<{ customType: string; data: unknown }> = [];
	const customOptions: Array<{ overlay?: boolean }> = [];
	const entryRenderers = new Map<string, unknown>();
	let nextPlanReview: PlanReviewDialogChoice | undefined;
	let nextCustomPick: PlanReviewDialogChoice | undefined;
	const commands = new Map<string, RegisteredCommand>();
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();

	const ctx = {
		ui: {
			notify: (message: string) => notifications.push(message),
			setStatus: () => {},
			theme: { fg: (_color: string, text: string) => text },
			custom: async (_factory: unknown, options?: { overlay?: boolean }) => {
				customOptions.push(options ?? {});
				return nextCustomPick;
			},
			select: async (title: string) => {
				selectCalls.push(title);
				return undefined;
			},
			planReview: async (plan: string) => {
				planReviewCalls.push(plan);
				return nextPlanReview;
			},
		},
		hasUI: true,
		mode: "rpc",
		cwd: "/tmp",
		sessionManager: { getSessionId: () => "session-1" },
	} as unknown as ExtensionContext;

	const pi = {
		registerFlag: () => {},
		registerCommand: (name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
			commands.set(name, options as RegisteredCommand);
		},
		registerShortcut: () => {},
		registerTool: (tool: ToolDefinition) => {
			tools.set(tool.name, tool);
		},
		sendUserMessage: () => {},
		appendEntry: (customType: string, data: unknown) => {
			appendedEntries.push({ customType, data });
		},
		registerEntryRenderer: (customType: string, renderer: unknown) => {
			entryRenderers.set(customType, renderer);
		},
		getFlag: () => false,
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, handler);
		},
		events: createEventBus(),
	} as unknown as ExtensionAPI;
	registerPlan(pi);
	// Stand in for the permissions extension: publish the runtime's link so the
	// plan extension couples to the shared holder.
	publishPlanLink(pi, planLinkFor(sharedPermissionState));

	const inputHandler = handlers.get("input");
	assert.ok(inputHandler, "input handler must be registered");
	const exit = tools.get("ExitPlanMode");
	assert.ok(exit, "ExitPlanMode tool must be registered");

	return {
		notifications,
		selectCalls,
		planReviewCalls,
		appendedEntries,
		customOptions,
		ui: ctx.ui as unknown as Record<string, unknown>,
		get nextPlanReview() {
			return nextPlanReview;
		},
		set nextPlanReview(choice: PlanReviewDialogChoice | undefined) {
			nextPlanReview = choice;
		},
		set nextCustomPick(choice: PlanReviewDialogChoice | undefined) {
			nextCustomPick = choice;
		},
		get nextCustomPick() {
			return nextCustomPick;
		},
		input: (text: string) => inputHandler({ type: "input", text, source: "interactive" } as InputEvent, ctx),
		runCommand: async (name: string, args: string, overrides: Record<string, unknown> = {}) => {
			const command = commands.get(name);
			assert.ok(command, `${name} command must be registered`);
			await command.handler(args, { ...ctx, ...overrides } as unknown as ExtensionCommandContext);
		},
		exitPlanMode: async (overrides: { ui?: unknown } & Record<string, unknown> = {}) => {
			const result = await exit.execute("call-1", {}, undefined as never, () => {}, {
				...ctx,
				...overrides,
			} as unknown as ExtensionToolContext);
			const block = result.content[0];
			assert.equal(block.type, "text");
			return { text: block.text, terminate: result.terminate };
		},
	};
}

/** Enter plan mode and write a real plan file so ExitPlanMode passes its preconditions. */
async function enterPlanModeWithPlan(h: Harness, plan = "# Plan\n\nDo the thing."): Promise<void> {
	assert.deepEqual(await h.input("enter plan mode"), { action: "handled" });
	assert.equal(planState.enabled, true);
	const planFilePath = planState.planFilePath;
	assert.ok(planFilePath);
	writeFileSync(planFilePath, plan, "utf-8");
}

describe("ExitPlanMode with a host plan-review dialog", () => {
	it("approve & auto-accept edits leaves plan mode in acceptEdits", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h);
		h.nextPlanReview = "approveAcceptEdits";
		const result = await h.exitPlanMode();
		assert.equal(planState.enabled, false);
		assert.equal(sharedPermissionState.mode, "acceptEdits");
		assert.ok(result.text.includes("acceptEdits"));
	});

	it("approve & bypass permissions leaves plan mode in bypass and says so", async () => {
		const h = harness();
		sharedPermissionState.mode = "acceptEdits";
		await enterPlanModeWithPlan(h);
		h.nextPlanReview = "approveBypass";
		const result = await h.exitPlanMode();
		assert.equal(planState.enabled, false);
		assert.equal(sharedPermissionState.mode, "bypass");
		assert.ok(result.text.includes("bypass permissions"));
	});

	it("stay (and dismiss) keep plan mode active and end the turn", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h);
		h.nextPlanReview = "stay";
		const stay = await h.exitPlanMode();
		assert.equal(planState.enabled, true);
		assert.ok(stay.text.includes("stay in plan mode"));
		assert.equal(stay.terminate, true, "the agent loop must stop and wait for a new prompt");

		h.nextPlanReview = undefined;
		const dismissed = await h.exitPlanMode();
		assert.equal(planState.enabled, true);
		assert.ok(dismissed.text.includes("stay in plan mode"));
		assert.equal(dismissed.terminate, true);
	});

	it("passes the plan markdown to the host dialog", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h, "# Plan\n\nDo the thing.");
		h.nextPlanReview = "stay";
		await h.exitPlanMode();
		assert.deepEqual(h.planReviewCalls, ["# Plan\n\nDo the thing."]);
	});
});

describe("ExitPlanMode without a host plan-review dialog", () => {
	it("falls back to the plain-text select", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h);
		h.nextPlanReview = undefined;
		// Strip the planReview handler to emulate a host without the dialog.
		const result = await h.exitPlanMode({
			ui: {
				select: async (title: string) => {
					h.selectCalls.push(title);
					return undefined;
				},
				notify: () => {},
			},
		});
		assert.deepEqual(h.planReviewCalls, []);
		assert.equal(h.selectCalls.length, 1);
		assert.ok(h.selectCalls[0].includes("Plan ready for review"));
		assert.equal(planState.enabled, true);
		assert.ok(result.text.includes("stay in plan mode"));
		assert.equal(result.terminate, true);
	});
});

describe("/plan show in the TUI", () => {
	it("appends the plan as the inline block and opens no dialog", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h, "# Plan\n\nDo the thing.");
		await h.runCommand("plan", "show", { mode: "tui" });

		assert.deepEqual(h.appendedEntries, [
			{ customType: "plan", data: { title: "Plan", plan: "# Plan\n\nDo the thing." } },
		]);
		assert.deepEqual(h.customOptions, [], "read-only view needs no prompt");
	});
});

describe("ExitPlanMode in the TUI", () => {
	it("appends the plan to the transcript and prompts inline", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h, "# Plan\n\nDo the thing.");
		h.nextCustomPick = "approveAuto";
		const result = await h.exitPlanMode({ mode: "tui", ui: { ...h.ui, planReview: undefined } });

		assert.deepEqual(h.appendedEntries, [
			{ customType: "plan", data: { title: "Plan ready for review", plan: "# Plan\n\nDo the thing." } },
		]);
		assert.deepEqual(
			h.customOptions,
			[{ overlay: false }],
			"the prompt takes the inline editor slot, not an overlay",
		);
		assert.equal(planState.enabled, false);
		assert.equal(sharedPermissionState.mode, "auto");
		assert.ok(result.text.includes("auto"));
	});

	it("keeps plan mode when the inline prompt is dismissed", async () => {
		const h = harness();
		await enterPlanModeWithPlan(h);
		h.nextCustomPick = undefined;
		const dismissed = await h.exitPlanMode({ mode: "tui", ui: { ...h.ui, planReview: undefined } });

		assert.equal(planState.enabled, true);
		assert.equal(dismissed.terminate, true, "the agent loop must stop and wait for a new prompt");
		assert.equal(h.appendedEntries.length, 1, "the plan stays in the transcript");
	});
});
