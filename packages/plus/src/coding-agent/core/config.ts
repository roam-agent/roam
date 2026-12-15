/**
 * Wrapper for packages/coding-agent/src/config.ts.
 *
 * Pass-through except APP_NAME/APP_TITLE: the plus CLI identifies as "roam"
 * (roam) in CLI text, while the terminal tab title brands as "roam".
 * Scope is the display name only — everything upstream derives
 * internally from its own module-local constants keeps pi naming (config dir
 * ".pi", PI_-prefixed env vars, debug log path), so plus shares pi's config
 * and session layout.
 *
 * Also shadows getSessionsDir: session transcripts are shared storage, so the
 * store is the base agent dir's `sessions` tree (see ./profile-settings.ts
 * getSessionsRootDir), never a link inside the profile dir.
 *
 * Also shadows getAuthPath/getModelsPath: under a hub profile the credentials and
 * the model declarations are the profile's (they live in the profile dir), while
 * the process runs on the shared agent dir. Everything else that upstream derives
 * from the agent dir is genuinely shared and needs no shadow.
 *
 * Also shadows usesDefaultAgentDir: upstream's only use is the resume command
 * (`To resume this session:`, the terminal's OSC 7577 command), where a false
 * answer adds `--agent-dir <dir>`. Sessions are not profile isolated, so a
 * profile dir needs no flag to find the transcript; printing it would pin the
 * resume to one profile instead of letting the hub resolve it.
 *
 * Also shadows the package-asset directory getters: the compiled roam bundles
 * (packages/plus-cli/dist/npm/, packages/plus-api/dist/npm/) ship their assets
 * directly in the package root (modes/, core/) rather than in a src/ or dist/
 * tree, so upstream's src-or-dist detection cannot find them. Source-mode runs
 * (./roam) keep the upstream implementations.
 */
export * from "../../../../coding-agent/src/config.ts";

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	getAgentDir,
	getPackageDir,
	getExportTemplateDir as upstreamGetExportTemplateDir,
	getInteractiveAssetsDir as upstreamGetInteractiveAssetsDir,
	getThemesDir as upstreamGetThemesDir,
	usesDefaultAgentDir as upstreamUsesDefaultAgentDir,
} from "../../../../coding-agent/src/config.ts";
import { getProfileAuthPath, getProfileModelsPath, getSessionsRootDir, hubProfileNameFor } from "./profile-settings.ts";

export const APP_NAME: string = "roam";
export const APP_TITLE: string = "roam";

/**
 * Session store root, shadowing upstream's `<agent dir>/sessions`. Upstream
 * uses this for its no-argument session listing, so a profile run sees the
 * shared history instead of the (now never created) profile-side copy. Every
 * other session path is routed by ./session-manager.ts, which also honours a
 * per-call `--session-dir`; this getter cannot know about those.
 */
export function getSessionsDir(): string {
	return getSessionsRootDir();
}

/**
 * True for a hub profile agent dir as well as the default one: the transcript is
 * in the shared store either way, so the resume command needs only `--session`.
 * Any other agent dir (a plain `--agent-dir`) keeps upstream's answer, whose
 * resume command must name it to stay on the same config.
 */
export function usesDefaultAgentDir(): boolean {
	return hubProfileNameFor(getAgentDir()) !== undefined || upstreamUsesDefaultAgentDir();
}

/**
 * auth.json of the profile when a profile is active, else the agent dir's own.
 * Shadowed so every caller that creates a credential store from the default path
 * (login flows, status text, plain `pi`) writes the profile's file without
 * knowing about profiles.
 */
export function getAuthPath(): string {
	return getProfileAuthPath();
}

/**
 * models.json of the profile when a profile is active, else the agent dir's own.
 * The model store cache next to it stays in the shared agent dir: it is provider
 * metadata, not a profile setting.
 */
export function getModelsPath(): string {
	return getProfileModelsPath();
}

/** True when running from the staged bundle, whose package root has neither src/ nor dist/. */
function isStagedBundle(): boolean {
	const packageDir = getPackageDir();
	return !existsSync(join(packageDir, "src")) && !existsSync(join(packageDir, "dist"));
}

export function getThemesDir(): string {
	if (isStagedBundle()) return join(getPackageDir(), "modes", "interactive", "theme");
	return upstreamGetThemesDir();
}

export function getExportTemplateDir(): string {
	if (isStagedBundle()) return join(getPackageDir(), "core", "export-html");
	return upstreamGetExportTemplateDir();
}

export function getInteractiveAssetsDir(): string {
	if (isStagedBundle()) return join(getPackageDir(), "modes", "interactive", "assets");
	return upstreamGetInteractiveAssetsDir();
}

// Must be shadowed too: upstream's own getBundledInteractiveAssetPath binds the
// upstream getInteractiveAssetsDir, bypassing the shadow above.
export function getBundledInteractiveAssetPath(name: string): string {
	return join(getInteractiveAssetsDir(), name);
}
