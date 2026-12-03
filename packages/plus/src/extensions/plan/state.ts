/**
 * Per-session plan mode state.
 *
 * State lives for the lifetime of the extension runtime: it survives
 * `/reload` (the runtime is reused) and is reset on session replacement
 * (`new`/`resume`/`fork`) in the session_start handler.
 *
 * One instance per runtime lives in the runtime's plan-permission link
 * (link.ts), keyed by the runtime's permission holder: plan mode activates
 * both the plan extension's gate and the permission mode "plan" gate, and
 * both must agree on the plan-file carve-out or the second gate blocks
 * writes to the plan file itself.
 */

export interface PlanModeState {
	enabled: boolean;
	planFilePath: string | undefined;
}

export function createPlanState(): PlanModeState {
	return { enabled: false, planFilePath: undefined };
}
