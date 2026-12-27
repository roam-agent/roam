/**
 * Regression tests for plan-mode coupling in embedding hosts (roam-desktop).
 *
 * The host injects a per-tab permission holder into
 * `createPermissionsExtension`, so plan-mode engage/exit must couple to THAT
 * holder — and to that runtime's plan gate state. Before the per-runtime link
 * (src/extensions/plan/link.ts) both were process-global last-registration-
 * wins holders: with two tabs in one process, tab A's approved ExitPlanMode
 * wrote "bypass" into whichever tab registered last, so tab A's gate
 * re-engaged plan mode on the next tool call and every later write was
 * blocked with "Plan mode is active".
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createEventBus } from "../../../coding-agent/src/core/event-bus.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	InputEvent,
	ToolCallEvent,
	ToolDefinition,
} from "../../../coding-agent/src/core/extensions/types.ts";
import {
	createPermissionsExtension,
	type PermissionMode,
	type PermissionModeState,
	sharedPermissionState,
} from "../../src/extensions/permissions/index.ts";
import { registerPlan } from "../../src/extensions/plan/index.ts";
import { planLinkFor } from "../../src/extensions/plan/link.ts";

/** Unique per harness so runtimes never share a plan file on disk. */
let sessionSeq = 0;

/** One runtime (one desktop tab): permissions + plan on a shared event bus. */
interface RuntimeHarness {
	/** Host-injected mode holder; what the desktop dropdown reads and writes. */
	holder: PermissionModeState;
	/** This runtime's plan gate state (the "plan" gate's carve-out source). */
	planState: { enabled: boolean; planFilePath: string | undefined };
	/** Mode changes mirrored to the host via `onModeChange`. */
	modeChanges: PermissionMode[];
	/** The context's UI: set `planReview` to answer the ExitPlanMode dialog. */
	ui: { planReview?: (plan: string) => Promise<"approve" | "approveBypass"> };
	/** Fire the plan extension's `input` handler (natural-language intent). */
	input: (text: string) => unknown;
	/** Fire the permissions extension's `tool_call` gate for this runtime. */
	gateToolCall: (event: ToolCallEvent) => unknown;
	/** Fire the plan extension's `before_agent_start` and return the system-prompt sections. */
	beforeAgentStart: () => Promise<Record<string, string>>;
	/** Call a tool the plan extension registered (EnterPlanMode, ExitPlanMode). */
	runTool: (name: string) => Promise<{ text: string }>;
}

/**
 * Model the desktop runtime: a host-owned per-tab holder passed to the
 * permissions factory, plus the plan extension the SDK registers, both
 * loaded against one event bus (as in one session runtime).
 *
 * `planFirst` flips the extension load order: the link hand-off must work in
 * both directions (announce now, and re-announce on query).
 */
function runtimeHarness(options: { planFirst?: boolean } = {}): RuntimeHarness {
	// A host-injected holder, deliberately not the module default.
	const holder: PermissionModeState = { mode: "bypass" };
	const link = planLinkFor(holder);
	link.planState.enabled = false;
	link.planState.planFilePath = undefined;
	sharedPermissionState.mode = "bypass";
	const sessionId = `plan-link-${++sessionSeq}`;

	const modeChanges: PermissionMode[] = [];
	const tools = new Map<string, ToolDefinition>();
	const planHandlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const permissionsHandlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();

	const ui: RuntimeHarness["ui"] & Record<string, unknown> = {
		notify: () => {},
		setStatus: () => {},
		theme: { fg: (_color: string, text: string) => text },
	};
	const ctx = {
		ui,
		hasUI: true,
		cwd: "/tmp",
		sessionManager: { getSessionId: () => sessionId },
	} as unknown as ExtensionToolContext;

	// One bus per runtime: the permissions extension announces its link on it
	// and the plan extension subscribes to it.
	const events = createEventBus();

	// The host wires the permissions extension with its per-tab holder
	// (desktop: one runtime per tab, the factory runs at runtime creation).
	const loadPermissions = () => {
		const permissions = createPermissionsExtension({
			state: holder,
			onModeChange: (mode) => modeChanges.push(mode),
		});
		if (typeof permissions === "function") throw new Error("expected the named-extension object form");
		permissions.factory({
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				permissionsHandlers.set(event, handler);
			},
			registerCommand: () => {},
			events,
		} as unknown as ExtensionAPI);
	};

	// The SDK loads the plan extension alongside it.
	const loadPlan = () => {
		registerPlan({
			registerFlag: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerEntryRenderer: () => {},
			sendUserMessage: () => {},
			getFlag: () => false,
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				planHandlers.set(event, handler);
			},
			events,
		} as unknown as ExtensionAPI);
	};

	if (options.planFirst) {
		loadPlan();
		loadPermissions();
	} else {
		loadPermissions();
		loadPlan();
	}

	const inputHandler = planHandlers.get("input");
	assert.ok(inputHandler, "input handler must be registered");
	const gateHandler = permissionsHandlers.get("tool_call");
	assert.ok(gateHandler, "permissions tool_call handler must be registered");

	return {
		holder,
		planState: link.planState,
		modeChanges,
		ui,
		input: (text: string) => inputHandler({ type: "input", text, source: "interactive" } as InputEvent, ctx),
		gateToolCall: (event: ToolCallEvent) => gateHandler(event, ctx),
		beforeAgentStart: async () => {
			const handler = planHandlers.get("before_agent_start");
			assert.ok(handler, "before_agent_start handler must be registered");
			const sections: Record<string, string> = {};
			await handler({ type: "before_agent_start", systemPromptOptions: { sections } }, ctx);
			return sections;
		},
		runTool: async (name) => {
			const tool = tools.get(name);
			assert.ok(tool, `${name} must be registered`);
			const result = await tool.execute("tc-1", {}, undefined, undefined, ctx);
			return { text: (result.content[0] as { text: string }).text };
		},
	};
}

function writeCall(path: string, toolCallId = "call-1"): ToolCallEvent {
	return { type: "tool_call", toolCallId, toolName: "write", input: { path } } as ToolCallEvent;
}

describe("plan mode with a host-injected permission holder", () => {
	it("drops plan mode when the host switches the holder away from plan", async () => {
		const h = runtimeHarness();
		await h.input("enter plan mode");
		assert.equal(h.planState.enabled, true);

		// The desktop permission picker writes the holder directly (no runtime call).
		h.holder.mode = "bypass";
		const sections = await h.beforeAgentStart();
		assert.equal(h.planState.enabled, false, "plan mode must end when the host leaves the plan permission mode");
		assert.equal(h.planState.planFilePath, undefined);
		assert.equal(sections.plan_mode, undefined, "the next prompt must not carry the plan-mode section");
		assert.equal(await h.gateToolCall(writeCall("/tmp/other.md")), undefined, "writes run again in bypass");
	});

	it("engages plan mode when the host switches the holder to plan", async () => {
		const h = runtimeHarness();
		h.holder.mode = "plan";
		const sections = await h.beforeAgentStart();
		assert.equal(h.planState.enabled, true);
		assert.ok(h.planState.planFilePath);
		assert.ok(sections.plan_mode, "the prompt must carry the plan-mode section");
	});

	it("couples plan engage/exit to the injected holder, not the module default", async () => {
		const h = runtimeHarness();
		await h.input("enter plan mode");
		assert.equal(h.holder.mode, "plan");
		assert.equal(sharedPermissionState.mode, "bypass");
		assert.deepEqual(h.modeChanges, ["plan"]);

		await h.input("exit plan mode");
		assert.equal(h.holder.mode, "bypass");
		assert.deepEqual(h.modeChanges, ["plan", "bypass"]);
	});

	it("keeps plan mode alive across the gate's per-tool-call sync (ExitPlanMode precondition)", async () => {
		const h = runtimeHarness();
		await h.input("enter plan mode");
		assert.equal(h.planState.enabled, true);
		const planFilePath = h.planState.planFilePath;
		assert.ok(planFilePath);

		// The first gated tool call used to sync the plan gate state from the
		// module default ("bypass") and tear plan mode down right here.
		const allow = await h.gateToolCall(writeCall(planFilePath));
		expect(allow).toBeUndefined();
		assert.equal(h.planState.enabled, true);

		// Non-plan writes stay blocked while plan mode is active.
		const block = await h.gateToolCall(writeCall("/tmp/other.md", "call-2"));
		assert.deepEqual((block as { block: boolean }).block, true);
	});

	it("couples through the link when the plan extension loads first", async () => {
		const h = runtimeHarness({ planFirst: true });
		await h.input("enter plan mode");
		assert.equal(h.holder.mode, "plan", "the permissions extension must find the link it published later");
		assert.equal(sharedPermissionState.mode, "bypass");

		const planFilePath = h.planState.planFilePath;
		assert.ok(planFilePath);
		assert.equal(await h.gateToolCall(writeCall(planFilePath)), undefined);

		await h.input("exit plan mode");
		assert.equal(h.holder.mode, "bypass");
	});
});

describe("plan mode across two runtimes in one process", () => {
	// The desktop bug in its exact shape: two tabs, one process. Tab A is in
	// plan mode; its ExitPlanMode approve-and-run must release tab A's holder.
	it("keeps each runtime's holder and plan gate state independent", async () => {
		const tabA = runtimeHarness();
		const tabB = runtimeHarness();

		await tabA.input("enter plan mode");
		assert.equal(tabA.holder.mode, "plan");
		assert.equal(tabB.holder.mode, "bypass", "tab A's engage must not write tab B's holder");
		assert.equal(tabB.planState.enabled, false, "tab A's engage must not enable tab B's plan gate");

		// Tab B gates a call while tab A is in plan mode: its bypass stays open.
		assert.equal(await tabB.gateToolCall(writeCall("/tmp/other.md")), undefined);

		// Approve-and-run in tab A: the click that failed in the bug report.
		const planFile = tabA.planState.planFilePath;
		assert.ok(planFile);
		writeFileSync(planFile, "# Plan\n\n1. Do the thing.\n", "utf-8");
		tabA.ui.planReview = async () => "approveBypass";
		const exited = await tabA.runTool("ExitPlanMode");
		assert.match(exited.text, /approve & bypass permissions/);

		// The release landed in tab A's own holder, so tab A's next call runs —
		// this is the call the bug kept blocking.
		assert.equal(tabA.holder.mode, "bypass", "tab A's release must write tab A's holder");
		assert.equal(tabA.planState.enabled, false);
		assert.equal(await tabA.gateToolCall(writeCall("/tmp/scratch.txt")), undefined);

		// Tab B is exactly where it was.
		assert.equal(tabB.holder.mode, "bypass");
		assert.equal(tabB.planState.enabled, false);
	});
});
