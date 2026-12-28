/**
 * Plan mode (openclaude/Claude Code style): a read-only research phase where
 * the model investigates the codebase, writes an implementation plan to the
 * session plan file (<base agent dir>/plans/<sessionId>.md — the only file it
 * may edit), and ends by calling ExitPlanMode to present the plan for approval.
 *
 * Entry points: the model calls EnterPlanMode (asks the user to confirm), or
 * the user runs /plan, presses ctrl+alt+p, prompts "enter plan mode" /
 * "exit plan mode", or launches with --plan. While active, a <plan_mode>
 * system-prompt section drives the workflow and the
 * tool_call gate (gate.ts) enforces read-only: edit/write are restricted to
 * the plan file, bash and powershell to a read-only command allowlist, and
 * non-allowlisted custom tools (subagent unless the read-only "explore" type)
 * are blocked.
 *
 * ExitPlanMode appends the plan to the transcript as rendered markdown and
 * asks for Approve / Stay choices inline in the editor slot (Claude Code
 * style; a plain-text select on non-TUI hosts); approval turns plan mode off
 * and returns the approved plan to the model with full tool access. State is
 * per-session in memory (reset on new/resume/fork).
 *
 * Plan mode is coupled to the permissions extension: activating it switches
 * the runtime's permission mode to "plan" (so the footer indicator and the
 * permission gate follow), and deactivating restores the mode that was set
 * before plan mode engaged. The footer indicator is rendered solely by the
 * permissions layer (plus footer wrapper / host UI) — this extension does
 * not set its own status slot. The coupling rides the runtime's
 * plan-permission link (link.ts): the plan gate state lives in the link, so
 * the permission mode "plan" gate applies the same plan-file carve-out
 * instead of a second, carve-out-less gate that would block writes to the
 * plan file itself, and mode switches write the same permission holder the
 * runtime's permissions gate reads.
 */

import * as fs from "node:fs";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "../../../../coding-agent/src/core/extensions/types.ts";
import type { PermissionMode, PermissionModeState } from "../permissions/index.ts";
import { PLAN_ENTRY_TYPE, PlanEntryComponent, type PlanEntryData } from "./entry.ts";
import { PLAN_APPROVED_CHANNEL } from "./events.ts";
import { PLAN_REVIEW_CHOICES, type PlanReviewDialogChoice, PlanReviewPromptComponent } from "./review-prompt.ts";

export type { PlanReviewDialogChoice };

import { decideArchitectSwap, readArchitectSettings } from "./architect.ts";
import { gateToolCall } from "./gate.ts";
import { type PlanPermissionLink, subscribePlanLink } from "./link.ts";
import { planFilePathFor, readPlan, writePlan } from "./plan-file.ts";
import { buildPlanModeSection, PLAN_MODE_SECTION_NAME } from "./prompt.ts";
import { createPlanState, type PlanModeState } from "./state.ts";
import { EnterPlanModeParams, ExitPlanModeParams } from "./tools.ts";

function sessionIdFor(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId() || "default";
	} catch {
		return "default";
	}
}

/**
 * Optional {@link ExtensionUIContext} extension SDK hosts provide via
 * createPlusUIContext to take over the plan-review presentation. Must honor
 * the canonical {@link PlanReviewDialogChoice} set (review-prompt.ts) — the ids
 * and labels are the contract shared with the TUI component and the
 * plain-text select fallback. undefined = dismissed.
 */
export interface PlanReviewDialogUI {
	planReview(plan: string): Promise<PlanReviewDialogChoice | undefined>;
}

/** Review outcome: approve (always with a permission mode) / stay. */
interface PlanReviewResult {
	choice: "approve" | "stay";
	/** Engage this permission mode on approval (approve-and-run choices). */
	permissionMode?: PermissionMode;
}

/**
 * Map a canonical review pick to the review outcome — the single mapping
 * every presentation path (host dialog, TUI component, select fallback)
 * funnels through, so the CLI and embedding hosts can't drift apart.
 */
function resolveReviewPick(pick: PlanReviewDialogChoice | undefined): PlanReviewResult {
	if (pick === "approveAcceptEdits") return { choice: "approve", permissionMode: "acceptEdits" };
	if (pick === "approveAuto") return { choice: "approve", permissionMode: "auto" };
	if (pick === "approveBypass") return { choice: "approve", permissionMode: "bypass" };
	return { choice: "stay" };
}

/**
 * Present the plan for approval. Hosts with a dedicated plan-review dialog
 * (roam-desktop) render the markdown themselves; the interactive TUI appends
 * the plan to the transcript and shows only the choices in the editor slot,
 * so the plan stays readable above the prompt; other RPC / headless hosts
 * fall back to the plain-text select. All three present the same canonical
 * choices (PLAN_REVIEW_CHOICES) and map picks through resolveReviewPick; a
 * dismissed dialog behaves like "stay".
 */
async function reviewPlan(pi: ExtensionAPI, ctx: ExtensionContext, plan: string): Promise<PlanReviewResult> {
	const planReview = (ctx.ui as Partial<PlanReviewDialogUI>).planReview;
	if (planReview) {
		return resolveReviewPick(await planReview(plan));
	}
	if (ctx.mode !== "tui") {
		const picked = await ctx.ui.select(
			`Plan ready for review:\n\n${plan}\n\nWhat next?`,
			PLAN_REVIEW_CHOICES.map((choice) => choice.label),
		);
		return resolveReviewPick(PLAN_REVIEW_CHOICES.find((choice) => choice.label === picked)?.id);
	}
	pi.appendEntry<PlanEntryData>(PLAN_ENTRY_TYPE, { title: "Plan ready for review", plan });
	const pick = await ctx.ui.custom<PlanReviewDialogChoice | undefined>(
		(_tui, theme, _kb, done) => new PlanReviewPromptComponent({ theme, onDone: done }),
		{ overlay: false },
	);
	return resolveReviewPick(pick);
}

/** Show the plan read-only (/plan show) as the same inline transcript block. */
function showPlanView(pi: ExtensionAPI, ctx: ExtensionContext, plan: string): void {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(plan, "info");
		return;
	}
	pi.appendEntry<PlanEntryData>(PLAN_ENTRY_TYPE, { title: "Plan", plan });
}

export function registerPlan(pi: ExtensionAPI): void {
	// The runtime's link arrives from the permissions extension during load,
	// before any handler runs (the announce/query pair covers either load
	// order). Without a permissions extension in the runtime, the plan
	// extension runs on its own fallback holder and state.
	const fallbackHolder: PermissionModeState = { mode: "bypass" };
	const fallbackPlanState = createPlanState();
	// The plan block renders inline in the transcript (appendEntry in reviewPlan
	// and /plan show), so the renderer has to exist before either appends.
	pi.registerEntryRenderer<PlanEntryData>(PLAN_ENTRY_TYPE, (entry, _options, theme) =>
		entry.data ? new PlanEntryComponent(theme, entry.data) : undefined,
	);
	let link: PlanPermissionLink | undefined;
	subscribePlanLink(pi, (published) => {
		link = published;
	});
	const state = (): PlanModeState => link?.planState ?? fallbackPlanState;
	const permissionHolder = (): PermissionModeState => link?.permission ?? fallbackHolder;
	// Permission mode in effect before plan mode auto-switched it to "plan";
	// restored on exit so the user lands back where they were.
	let prePlanPermissionMode: PermissionMode | undefined;
	// Architect mode (architectMode setting) bookkeeping, per runtime like the
	// plan state: whether the sage swap engaged, the model it switched to
	// (undefined when the session already ran the sage and only recorded), and
	// the model active when plan mode engaged (restored on exit).
	let architectApplied = false;
	let architectAppliedModel: ExtensionContext["model"];
	let architectPrePlanModel: ExtensionContext["model"];

	/**
	 * Write the runtime's permission mode from the plan side (engage, exit,
	 * approve-and-run): the holder the runtime's permissions gate reads, the
	 * host UI, and the session's persisted mode. Skips the write when the
	 * mode already matches, so re-approvals record no duplicate entry.
	 */
	function writePermissionMode(mode: PermissionMode): void {
		const holder = permissionHolder();
		if (holder.mode === mode) return;
		holder.mode = mode;
		link?.notifyModeChange(mode);
		link?.recordModeChange(mode);
	}

	/**
	 * Reconcile plan state with the permission mode holder. The host (roam-desktop)
	 * and /permissions / Shift+Tab switch modes by writing the holder directly;
	 * without this, plan mode stayed latched in the prompt and tools until the
	 * permissions gate's first tool_call sync — so a prompt sent after the user
	 * picked bypass still carried the <plan_mode> section. Call before acting on
	 * plan state (prompt build, input, /plan, tools, gate).
	 */
	function reconcileWithPermissionMode(ctx: ExtensionContext): void {
		const mode = permissionHolder().mode;
		const current = state();
		if (mode === "plan") {
			if (!current.enabled) current.enabled = true;
			if (!current.planFilePath) current.planFilePath = planFilePathFor(sessionIdFor(ctx));
		} else if (current.enabled) {
			current.enabled = false;
			current.planFilePath = undefined;
			prePlanPermissionMode = undefined;
		}
		syncArchitectMode(ctx);
	}

	/**
	 * Architect mode (architectMode setting): while plan mode is active the
	 * session model is the profile's sage (second declared model); on exit the
	 * pre-plan model is restored. Idempotent flip-detector off every reconcile,
	 * so every plan-mode entry path (EnterPlanMode tool, /plan, shortcut,
	 * natural language, host permission flip) swaps before the next model
	 * query — before_agent_start fires before the prompt is sent, in the CLI
	 * and in SDK/desktop hosts alike. The swap is best-effort: a sage the
	 * registry cannot serve leaves the current model in place.
	 */
	function syncArchitectMode(ctx: ExtensionContext): void {
		const decision = decideArchitectSwap({
			enabled: readArchitectSettings(ctx.cwd).enabled,
			planActive: state().enabled,
			scoped: Array.isArray(ctx.scopedModels) ? ctx.scopedModels : [],
			current: ctx.model,
			applied: architectApplied,
			appliedModel: architectAppliedModel,
			prePlanModel: architectPrePlanModel,
		});
		if (decision.type === "none") return;
		if (decision.type === "engage") {
			architectApplied = true;
			architectPrePlanModel = ctx.model;
			architectAppliedModel = decision.recordOnly ? undefined : decision.sage;
			if (decision.recordOnly) return;
			const model = ctx.modelRegistry.find(decision.sage.provider, decision.sage.id);
			if (!model) {
				ctx.ui.notify(
					`Architect mode: planner model ${decision.sage.provider}/${decision.sage.id} is not available; staying on the current model.`,
					"warning",
				);
				return;
			}
			pi.setModel(model).then(
				(ok) => {
					if (ok) {
						ctx.ui.notify(`Architect mode: planning with ${model.id}.`, "info");
					} else {
						// Refused (e.g. no credentials): roll the bookkeeping back so the
						// next reconcile can retry.
						architectApplied = false;
						architectPrePlanModel = undefined;
						architectAppliedModel = undefined;
					}
				},
				() => {
					// Leave the bookkeeping; the next reconcile retries the restore side.
				},
			);
			return;
		}
		architectApplied = false;
		architectPrePlanModel = undefined;
		architectAppliedModel = undefined;
		if (decision.type === "clear") return;
		const model = ctx.modelRegistry.find(decision.model.provider, decision.model.id);
		if (!model) return;
		pi.setModel(model).catch(() => {});
	}

	function activate(ctx: ExtensionContext): void {
		reconcileWithPermissionMode(ctx);
		state().planFilePath = planFilePathFor(sessionIdFor(ctx));
		state().enabled = true;
		// Couple through the link: the switch lands in the same holder the
		// runtime's permissions gate reads, so the gate's per-tool-call sync
		// keeps plan mode instead of tearing it straight back down on the
		// first tool call. The switch is also recorded for the session file,
		// so a resumed legacy session restores it.
		if (permissionHolder().mode !== "plan") {
			prePlanPermissionMode = permissionHolder().mode;
			writePermissionMode("plan");
		}
	}

	function deactivate(restoreOverride?: PermissionMode): void {
		state().enabled = false;
		state().planFilePath = undefined;
		// Land back on the pre-plan mode. When plan mode was engaged from the
		// permissions side (Shift+Tab / /permissions / host UI) there is no
		// recorded pre-plan mode — drop to "bypass" rather than staying in
		// "plan", which would keep the read-only gate latched after approval.
		// An explicit override (approve-and-run review choices) wins over both.
		// Like activate, the switch is recorded for session-file persistence;
		// note the pre-plan mode itself is not persisted, so a session resumed
		// into a restored "plan" mode exits to bypass.
		const restore = restoreOverride ?? prePlanPermissionMode ?? "bypass";
		prePlanPermissionMode = undefined;
		if (restoreOverride !== undefined || permissionHolder().mode === "plan") {
			writePermissionMode(restore);
		}
	}

	function toggle(ctx: ExtensionContext): void {
		if (state().enabled) {
			deactivate();
			ctx.ui.notify("Plan mode off — full tool access restored.", "info");
		} else {
			activate(ctx);
			ctx.ui.notify(`Plan mode on — read-only. Plan file: ${state().planFilePath}`, "info");
		}
	}

	async function editPlan(ctx: ExtensionContext): Promise<void> {
		const planFile = state().planFilePath;
		if (!planFile) {
			ctx.ui.notify("Plan mode is not active.", "warning");
			return;
		}
		const current = await readPlan(planFile);
		const edited = await ctx.ui.editor("Edit the plan", current);
		if (edited === undefined) {
			ctx.ui.notify("Plan edit cancelled.", "info");
			return;
		}
		await writePlan(planFile, edited);
		ctx.ui.notify(`Plan saved to ${planFile}`, "info");
	}

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only; the model writes a plan for approval before changing anything)",
		type: "boolean",
		default: false,
	});

	pi.registerCommand("plan", {
		description:
			"Toggle plan mode (no args), /plan <prompt> to plan a task, or /plan show | /plan edit the current plan",
		handler: async (args, ctx) => {
			reconcileWithPermissionMode(ctx);
			const arg = args.trim();
			if (arg === "") {
				toggle(ctx);
				return;
			}
			if (arg === "show") {
				const planFile = state().planFilePath;
				if (!planFile) {
					ctx.ui.notify("Plan mode is not active.", "warning");
					return;
				}
				const plan = await readPlan(planFile);
				if (plan.trim().length === 0) {
					ctx.ui.notify(`Plan file is empty: ${planFile}`, "info");
					return;
				}
				showPlanView(pi, ctx, plan);
				return;
			}
			if (arg === "edit") {
				await editPlan(ctx);
				return;
			}
			// Anything else is a task to plan: make sure plan mode is on, then
			// forward the text to the model as a user message (queued as
			// steering while the agent is streaming).
			if (!state().enabled) toggle(ctx);
			pi.sendUserMessage(arg, { deliverAs: "steer" });
		},
	});

	// ctrl+p / shift+ctrl+p cycle models; ctrl+alt+p is free (same chord the
	// coding-agent plan-mode example uses) and works under the vim editor.
	pi.registerShortcut("ctrl+alt+p", {
		description: "Toggle plan mode",
		handler: async (ctx) => {
			toggle(ctx);
		},
	});

	// Natural-language toggle: a bare "enter plan mode" / "exit plan mode"
	// prompt is consumed here (like /plan) instead of being sent to the model.
	pi.on("input", async (event, ctx) => {
		reconcileWithPermissionMode(ctx);
		if (event.images && event.images.length > 0) return { action: "continue" };
		const text = event.text.trim().toLowerCase();
		if (text === "enter plan mode" || text === "exit plan mode") {
			const enabling = text === "enter plan mode";
			if (enabling === state().enabled) {
				ctx.ui.notify(`Plan mode is already ${state().enabled ? "on" : "off"}.`, "info");
				return { action: "handled" };
			}
			toggle(ctx);
			return { action: "handled" };
		}
		return { action: "continue" };
	});

	pi.registerTool({
		name: "EnterPlanMode",
		label: "Enter Plan Mode",
		description:
			"Enter plan mode: a read-only research phase. You investigate the codebase, write an " +
			"implementation plan to the session plan file (the only file you may edit), and end by " +
			"calling ExitPlanMode to present the plan for approval. Use when the user asks you to plan " +
			"first, investigate before implementing, or design an approach before making changes.",
		parameters: EnterPlanModeParams,
		executionMode: "sequential",

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			reconcileWithPermissionMode(ctx);
			if (state().enabled) {
				return {
					content: [
						{ type: "text", text: `Plan mode is already active. The plan file is ${state().planFilePath}.` },
					],
					details: undefined,
				};
			}
			if (!ctx.hasUI) {
				throw new Error(
					"EnterPlanMode requires the interactive TUI (the user must confirm); continuing without plan mode.",
				);
			}
			const yes = await ctx.ui.confirm(
				"Enter plan mode?",
				"The agent becomes read-only and writes an implementation plan for your approval before making any changes.",
			);
			if (!yes) {
				return {
					content: [
						{ type: "text", text: "The user declined to enter plan mode. Proceed with normal execution." },
					],
					details: undefined,
				};
			}
			activate(ctx);
			return {
				content: [
					{
						type: "text",
						text:
							`Plan mode activated. Plan file: ${state().planFilePath}\n` +
							"Research the codebase read-only and write the plan to that file (it is the only file you may edit), " +
							"then call ExitPlanMode when the plan is ready for approval.",
					},
				],
				details: undefined,
			};
		},

		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("EnterPlanMode")), 0, 0);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", text?.type === "text" ? text.text : ""), 0, 0);
		},
	});

	pi.registerTool({
		name: "ExitPlanMode",
		label: "Exit Plan Mode",
		description:
			"Present the finished plan to the user for approval and exit plan mode. Call only when the " +
			"plan file is complete, diagrams included. On approval plan mode ends, full tool access is restored, and you " +
			"begin implementing the approved plan; on rejection you remain in plan mode with the user's " +
			"feedback. Never ask about plan approval in text — this tool is the approval flow.",
		parameters: ExitPlanModeParams,
		executionMode: "sequential",

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			reconcileWithPermissionMode(ctx);
			const planFile = state().planFilePath;
			if (!state().enabled || !planFile) {
				throw new Error(
					"Plan mode is not active. This tool is only for exiting plan mode after writing a plan. " +
						"If your plan was already approved, continue with implementation.",
				);
			}
			if (!ctx.hasUI) {
				throw new Error(
					"Plan approval requires the interactive TUI. Ask the user to run /plan to toggle plan mode off, then continue.",
				);
			}
			const plan = await readPlan(planFile);
			if (plan.trim().length === 0) {
				throw new Error(
					`The plan file is empty. Write the plan to ${planFile} first, then call ExitPlanMode again.`,
				);
			}

			const { choice, permissionMode } = await reviewPlan(pi, ctx, plan);

			if (choice === "approve") {
				deactivate(permissionMode);
				// deactivate has no ctx; run the architect restore now so the
				// model is back on the pre-plan model before implementation starts
				// (the next reconcile would also catch it, but only on the next event).
				syncArchitectMode(ctx);
				pi.events.emit(PLAN_APPROVED_CHANNEL, undefined);
				const modeNote =
					permissionMode === "acceptEdits"
						? ' The user chose "approve & auto-accept edits": permission mode is now acceptEdits — file edits run without asking; shell and other tools still ask first.'
						: permissionMode === "auto"
							? ' The user chose "approve & run in auto mode": permission mode is now auto — reads and in-project edits run without asking, and everything else is judged by an automatic classifier that blocks what looks risky (a block is still shown to the user for override).'
							: permissionMode === "bypass"
								? ' The user chose "approve & bypass permissions": permission mode is now bypass — execute the plan fully automatically.'
								: "";
				return {
					content: [
						{
							type: "text",
							text:
								"User has approved your plan. Plan mode is now OFF and you have full tool access." +
								modeNote +
								" Before implementing, create the task list from the plan: call TaskCreate once per implementation step in the plan's Tasks section (subject = the step, description = what to do and why), then mark the first task in progress. Keep the task list in step with the work as you go. Then implement the approved plan exactly as written:\n\n" +
								plan +
								"\n\nCreate the tasks now, then begin implementation.",
						},
					],
					details: undefined,
				};
			}

			// "Stay in plan mode" (or the dialog was dismissed). The user wants to
			// review the plan on their own schedule: terminate the tool batch so the
			// agent loop ends its turn and waits for the next prompt instead of
			// refining the plan unprompted.
			return {
				content: [
					{
						type: "text",
						text: "The user chose to stay in plan mode. Plan mode remains active and the plan was not approved; stop here and wait for the user's next instruction.",
					},
				],
				details: undefined,
				terminate: true,
			};
		},

		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("ExitPlanMode")), 0, 0);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", text?.type === "text" ? text.text : ""), 0, 0);
		},
	});

	// Read-only gate: blocks mutating tool calls while plan mode is active.
	pi.on("tool_call", async (event, ctx) => {
		reconcileWithPermissionMode(ctx);
		return gateToolCall(event, state(), ctx.cwd);
	});

	// Drive the workflow via a system-prompt section while plan mode is active.
	pi.on("before_agent_start", async (event, ctx) => {
		reconcileWithPermissionMode(ctx);
		const planFile = state().planFilePath;
		if (!state().enabled || !planFile) return;
		event.systemPromptOptions.sections[PLAN_MODE_SECTION_NAME] = buildPlanModeSection({
			planFilePath: planFile,
			planExists: fs.existsSync(planFile),
		});
	});

	// Per-session state lifecycle.
	pi.on("session_start", async (event, ctx) => {
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			state().enabled = false;
			state().planFilePath = undefined;
			// Plan mode is off in the fresh session; undo the auto-switch so the
			// permission footer/gate return to the pre-plan mode as well. With no
			// recorded pre-plan mode (plan was engaged from the permissions
			// side), drop a lingering "plan" mode to bypass — otherwise the
			// permissions gate would lazily re-engage plan mode without the
			// plan workflow section for the new session. These are lifecycle
			// resets, not user mode choices: raw writes, no session-file entry —
			// on "resume" the permissions extension restores the persisted
			// mode after this handler (it is registered later) and re-engages
			// the gate via syncPlanGateState when that mode is "plan".
			if (prePlanPermissionMode !== undefined) {
				const holder = permissionHolder();
				holder.mode = prePlanPermissionMode;
				link?.notifyModeChange(holder.mode);
				prePlanPermissionMode = undefined;
			} else if (permissionHolder().mode === "plan") {
				permissionHolder().mode = "bypass";
				link?.notifyModeChange("bypass");
			}
		}
		if (pi.getFlag("plan") === true && (event.reason === "startup" || event.reason === "new")) {
			state().enabled = true;
			if (permissionHolder().mode !== "plan") {
				prePlanPermissionMode = permissionHolder().mode;
				writePermissionMode("plan");
			}
		}
		// Recompute the plan file path (also covers /reload, where the flag and
		// enabled state survive but the session id context is fresh).
		if (state().enabled && !state().planFilePath) {
			state().planFilePath = planFilePathFor(sessionIdFor(ctx));
		}
	});
}

// Re-exported for tests and the plus extensions index.
export type { PlanModeState } from "./state.ts";
