/**
 * Per-runtime link between the plan extension and the permissions gate.
 *
 * The two extensions live in the same runtime (the CLI process, one
 * roam-desktop tab) and must couple to the same two objects: the plan
 * extension engages and disengages the permission holder the runtime's gate
 * reads, and the gate's "plan" mode reads the plan state the plan extension
 * owns. That coupling used to ride module-global, last-registration-wins
 * holders, which breaks with several runtimes in one process: with two
 * desktop tabs, an approved ExitPlanMode wrote the bypass mode into the
 * other tab's holder, the approving tab's own holder stayed "plan", and its
 * permissions gate re-engaged plan mode on the next tool call, so plan mode
 * could never be exited there. The same module-global plan state also leaked
 * one tab's plan mode (and plan file path) into the other's prompt and gate.
 *
 * The link is keyed by the permission holder — host-owned, one per runtime,
 * and it survives extension reloads, so the plan state in it survives
 * /reload too. The permissions extension hands the link to the plan
 * extension over the runtime's event bus, which is per-runtime by
 * construction; the announce/query pair covers both extension load orders.
 */

import type { ExtensionAPI } from "../../../../coding-agent/src/core/extensions/types.ts";
import type { PermissionMode, PermissionModeState } from "../permissions/index.ts";
import { createPlanState, type PlanModeState } from "./state.ts";

/** One runtime's plan-permission coupling. */
export interface PlanPermissionLink {
	/** Live plan-mode state; the runtime's permissions "plan" gate reads it for the plan-file carve-out. */
	readonly planState: PlanModeState;
	/** Permission holder the runtime's gate reads (host-injected per tab in embedders). */
	readonly permission: PermissionModeState;
	/** Mirror a mode change into the host UI; the permissions extension installs it at load. */
	notifyModeChange: (mode: PermissionMode) => void;
	/** Persist a mode change as a session entry; the permissions extension installs it at load. */
	recordModeChange: (mode: PermissionMode) => void;
}

const linksByHolder = new WeakMap<PermissionModeState, PlanPermissionLink>();

/** The link for a permission holder, created on first use; both extensions of one runtime resolve the same link through it. */
export function planLinkFor(holder: PermissionModeState): PlanPermissionLink {
	let link = linksByHolder.get(holder);
	if (!link) {
		link = {
			planState: createPlanState(),
			permission: holder,
			notifyModeChange: () => {},
			recordModeChange: () => {},
		};
		linksByHolder.set(holder, link);
	}
	return link;
}

/** Announced by the permissions extension when it publishes its runtime's link. */
const LINK_CHANNEL = "plan:permission-link";

/** Emitted by the plan extension when it subscribes, so a permissions extension that loaded first re-announces. */
const LINK_QUERY_CHANNEL = "plan:permission-link-query";

/** Publish the runtime's link (permissions side): announce now, and re-announce whenever the plan side asks. */
export function publishPlanLink(pi: ExtensionAPI, link: PlanPermissionLink): void {
	pi.events.on(LINK_QUERY_CHANNEL, () => {
		pi.events.emit(LINK_CHANNEL, link);
	});
	pi.events.emit(LINK_CHANNEL, link);
}

/** Receive the runtime's link (plan side); `onLink` fires synchronously when the permissions extension already published. */
export function subscribePlanLink(pi: ExtensionAPI, onLink: (link: PlanPermissionLink) => void): void {
	pi.events.on(LINK_CHANNEL, (payload) => {
		// In-process hand-off between our own two extensions; the bus payload is untyped.
		onLink(payload as PlanPermissionLink);
	});
	pi.events.emit(LINK_QUERY_CHANNEL, undefined);
}
