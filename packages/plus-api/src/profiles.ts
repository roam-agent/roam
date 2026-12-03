/**
 * Profile management for SDK hosts: a curated re-export of
 * @roam-agent/roam-hub (named pi profiles in ~/.pi/profiles.json plus the
 * per-profile materialized agent dirs — see that package for the file
 * contract). The `roam` CLI dispatches the same hub module at runtime;
 * bundling it here means an embedding host (e.g. a desktop app) delegates
 * profile management to roam-sdk instead of reimplementing the contract.
 *
 * Deliberately narrow: profiles.json CRUD, the per-directory profile memory
 * (getDirectoryProfile/recordDirectoryProfile/resolveProfileForDirectory —
 * the SDK form of the CLI's resolveLaunch precedence), materialization, and
 * the shared constants. The materializer's write*File helpers stay internal
 * (materializeProfile is the unit), and hub's CLI command layer
 * (commands.ts/launch.ts) is not part of this surface.
 */

export type { AgentSettingsData, CustomModel, ModelEntry, Profile, ProfilesData } from "@roam-agent/roam-hub";
export {
	AGENT_DIR,
	addProfile,
	addProfileModel,
	clearDefaultProfile,
	findProfile,
	getDefaultProfileName,
	getDirectoryProfile,
	loadProfiles,
	materializeProfile as hubMaterializeProfile,
	modelId,
	profileDirFor,
	recordDirectoryProfile,
	refreshSharedLinks,
	removeProfile,
	removeProfileDir,
	removeProfileModel,
	renameProfile,
	setDefaultProfile,
	setProfileDefaultModel,
	syncProfilePackagesToSource,
	THINKING_LEVELS,
	updateProfile,
} from "@roam-agent/roam-hub";

import * as path from "node:path";
import {
	getDefaultProfileName,
	getDirectoryProfile,
	materializeProfile as hubMaterializeProfile,
	loadProfiles,
	type Profile,
	profileDirFor,
} from "@roam-agent/roam-hub";
import { withAutoCustomModels } from "../../plus/src/hub/custom-models.ts";

// Unknown plain model ids are classified into custom model definitions at
// materialization time (shared with the roam CLI launch path) — see
// packages/plus/src/hub/custom-models.ts for why.
export function materializeProfile(name: string, profile: Profile): string {
	return hubMaterializeProfile(name, withAutoCustomModels(profile, name));
}

/** The profile a session started from `cwd` should run under: the directory's
 *  remembered profile (the one its last session used), else the stored
 *  default, else undefined (plain pi) — resolveLaunch's precedence without
 *  the CLI's `--as` flag, for hosts picking a profile themselves. */
export function resolveProfileForDirectory(cwd: string): string | undefined {
	return getDirectoryProfile(cwd) ?? getDefaultProfileName();
}

/** The stored profile whose materialized dir is `agentDir`, or undefined when
 *  agentDir is not a profile dir (a custom or the plain agent dir). Lets
 *  session creation record the directory memory for the profile it runs
 *  under without the host passing the name twice. */
export function profileNameForAgentDir(agentDir: string): string | undefined {
	const resolved = path.resolve(agentDir);
	for (const name of Object.keys(loadProfiles().profiles)) {
		if (path.resolve(profileDirFor(name)) === resolved) return name;
	}
	return undefined;
}
