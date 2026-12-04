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
	getPackageDir,
	getExportTemplateDir as upstreamGetExportTemplateDir,
	getInteractiveAssetsDir as upstreamGetInteractiveAssetsDir,
	getThemesDir as upstreamGetThemesDir,
} from "../../../../coding-agent/src/config.ts";
import { getSessionsRootDir } from "./profile-settings.ts";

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
