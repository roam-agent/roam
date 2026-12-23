/**
 * resource-loader.ts — shared-agent-dir split for DefaultResourceLoader.
 *
 * A hub profile dir is a settings overlay, not an agent dir (see
 * profile-settings.ts and packages/plus-api): extensions, skills, prompts,
 * themes, packages and sessions all live in the shared base agent dir
 * (`~/.pi/agent`). SDK hosts that serve several profiles from one process
 * (pi-plus-desktop opens one tab per profile) therefore pass the profile dir as
 * each call's `agentDir`; upstream's DefaultResourceLoader would treat that dir
 * as the agent dir and construct its DefaultPackageManager against it, so
 * `reload()` could only see per-profile npm/git trees.
 *
 * This wrapper normalizes `agentDir` through getProfileFilesLocation(): when a
 * profile is active the loader runs on the base agent dir, and a caller-supplied
 * settings manager is kept; without one it is created layered against the
 * profile dir so the profile's settings/auth/models still apply. Everything
 * else (skills, prompts, themes, package resolution/install roots) follows the
 * shared directory, exactly like a live session created by createPlusAgentSession.
 */
export * from "../../../../coding-agent/src/core/resource-loader.ts";

import type { DefaultResourceLoaderOptions } from "../../../../coding-agent/src/core/resource-loader.ts";
import { DefaultResourceLoader as UpstreamDefaultResourceLoader } from "../../../../coding-agent/src/core/resource-loader.ts";
import { getProfileFilesLocation } from "./profile-settings.ts";
import { openSettingsManager } from "./settings-manager.ts";

function normalizeResourceLoaderOptions(options: DefaultResourceLoaderOptions): DefaultResourceLoaderOptions {
	const location = getProfileFilesLocation(options.agentDir);
	if (!location) return options;
	const settingsManager =
		options.settingsManager ??
		openSettingsManager(options.cwd, location.baseDir, { profileDir: location.profileDir });
	return { ...options, agentDir: location.baseDir, settingsManager };
}

export class DefaultResourceLoader extends UpstreamDefaultResourceLoader {
	constructor(options: DefaultResourceLoaderOptions) {
		super(normalizeResourceLoaderOptions(options));
	}
}
