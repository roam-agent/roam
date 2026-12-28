// Architect mode settings and model-role resolution for roam plan mode.
// The "architectMode" key is not part of upstream's Settings interface
// (override policy: upstream stays pristine), so it goes through the shared
// layered settings.json storage (packages/plus/src/coding-agent/core/
// settings-layers.ts): project settings win over the agent dir, which wins
// over the base agent dir (the ~/.pi/agent settings a hub profile layers
// under), which wins over ~/.pi; any error or a non-object value means "fall
// through to the next source / defaults".
//
// When architect mode is on, plan mode plans with the profile's sage (its
// second declared model) and restores the pre-plan model on exit. Roles are
// positional: first model = craftsman (executor/default session model),
// second = sage (planner), third = courier (cheap side-call model, see the
// auto-mode classifier). A profile with a single model uses it for every
// role ("it is all").

import type { Model } from "@earendil-works/pi-ai/compat";
import type { ScopedModel } from "../../../../coding-agent/src/core/model-resolver.ts";
import { readLayeredSetting } from "../../coding-agent/core/settings-layers.ts";

export interface ArchitectSettings {
	/** Master switch: swap to the sage model while plan mode is active. Default false. */
	enabled: boolean;
}

const DEFAULTS: ArchitectSettings = { enabled: false };

/** Validate one layer's "architectMode" value; a valid object yields the recognized fields. */
function parseArchitectSettings(value: unknown): Partial<ArchitectSettings> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const architectMode = value as Record<string, unknown>;
	const settings: Partial<ArchitectSettings> = {};
	if (typeof architectMode.enabled === "boolean") settings.enabled = architectMode.enabled;
	return settings;
}

/** Effective architectMode settings for `cwd` (project > agent dir > base agent dir > ~/.pi, then defaults). */
export function readArchitectSettings(cwd: string): ArchitectSettings {
	const layer = readLayeredSetting(cwd, "architectMode", parseArchitectSettings);
	return { ...DEFAULTS, ...(layer ?? {}) };
}

export interface ArchitectRoles {
	/** First model: the executor — the default session model. */
	craftsman: Model<any> | undefined;
	/** Second model: the planner, used while plan mode is active. Always the craftsman when no second model is declared. */
	sage: Model<any> | undefined;
	/** Third model: cheap side-call model (auto-mode classifier). Always the craftsman when no third model is declared — the second model stays pure sage. */
	courier: Model<any> | undefined;
}

/**
 * Positional role mapping from the profile's declared model scope (the live
 * session list, craftsman first). Roles without a declared model fall back to
 * the craftsman, never to the sage: the second model is always only sage.
 * With no declared scope there is no list, so only the craftsman falls back
 * to the session model.
 */
export function resolveArchitectRoles(scoped: readonly ScopedModel[], current: Model<any> | undefined): ArchitectRoles {
	const craftsman = scoped[0]?.model ?? current;
	return {
		craftsman,
		sage: scoped[1]?.model ?? craftsman,
		courier: scoped[2]?.model ?? craftsman,
	};
}

/** Inputs for {@link decideArchitectSwap}; `applied*`/`prePlanModel` are the swap's bookkeeping. */
export interface ArchitectSwapInput {
	/** The architectMode setting. */
	enabled: boolean;
	/** Whether plan mode is currently active. */
	planActive: boolean;
	/** The session's scoped models (the profile's declared list). */
	scoped: readonly ScopedModel[];
	/** The session's current model. */
	current: Model<any> | undefined;
	/** Whether the swap already engaged (bookkeeping). */
	applied: boolean;
	/** The model the swap switched to, undefined when it only recorded (bookkeeping). */
	appliedModel: Model<any> | undefined;
	/** The model active when plan mode engaged (bookkeeping). */
	prePlanModel: Model<any> | undefined;
}

export type ArchitectDecision =
	| { type: "engage"; sage: Model<any>; recordOnly: boolean }
	| { type: "restore"; model: Model<any> }
	| { type: "clear" }
	| { type: "none" };

function sameModel(left: Model<any> | undefined, right: Model<any> | undefined): boolean {
	return left !== undefined && right !== undefined && left.provider === right.provider && left.id === right.id;
}

/**
 * Idempotent flip-detector for the architect swap, pure so the plan extension
 * and tests share the exact decision logic. Engage when plan mode turns on
 * (recordOnly when the session already runs the sage — nothing to switch);
 * restore the pre-plan model on exit, unless the user changed the model
 * mid-plan (bookkeeping drops, the user's pick stands); "none" while nothing
 * changes.
 */
export function decideArchitectSwap(input: ArchitectSwapInput): ArchitectDecision {
	const roles = resolveArchitectRoles(input.scoped, input.current);
	if (input.planActive) {
		if (input.applied || !input.enabled || !roles.sage) return { type: "none" };
		return { type: "engage", sage: roles.sage, recordOnly: sameModel(roles.sage, input.current) };
	}
	if (!input.applied) return { type: "none" };
	if (input.prePlanModel && (!input.appliedModel || sameModel(input.appliedModel, input.current))) {
		return { type: "restore", model: input.prePlanModel };
	}
	return { type: "clear" };
}
