/**
 * Hub-profile file layering for roam.
 *
 * A hub profile is a SETTINGS OVERLAY, not an agent dir. The process runs on
 * the shared agent dir (`~/.pi/agent`), so extensions, skills, prompts, themes,
 * packages, sessions, plans, memory, tasks, the model store and every other
 * runtime artifact are shared by construction — a profile dir holds no links
 * and no copies of them. Only these files are profile-scoped and live in the
 * profile dir (`~/.pi/pi-hub/profiles/<name>`): `settings.json`, `auth.json`,
 * `models.json`, `model-input.json` and hub's `packages.snapshot.json`.
 *
 * The profile is named by ROAM_PROFILE_DIR (set by the roam CLI) or, for a host
 * that points its per-call agent dir at the profile dir (the desktop, SDK
 * embedders), by the agent dir itself being a hub profile dir — see
 * getProfileFilesLocation().
 *
 * Settings are layered: the process reads BOTH the profile settings.json and the
 * shared agent settings.json and deep-merges them with the profile layer winning;
 * general settings live (and are written) in the shared agent settings.json, only
 * PROFILE_SETTINGS_KEYS persist into the profile file. Auth and models resolve to
 * the profile dir; everything else resolves to the agent dir.
 *
 * For an agent dir with no profile (plain pi) everything here is inert and
 * upstream's single-file behavior is unchanged.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR, ENV_SESSION_DIR, getAgentDir } from "../../../../coding-agent/src/config.ts";
import { resolvePath } from "../../../../coding-agent/src/utils/paths.ts";
import { stripBom } from "../../../../coding-agent/src/utils/text.ts";

export const ENV_BASE_AGENT_DIR = "ROAM_BASE_AGENT_DIR";

/**
 * Names the profile dir whose settings/auth/models files this process uses while
 * the agent dir stays shared. Set by the roam CLI for a profile launch; a host
 * that carries the profile per call passes the profile dir as its agent dir
 * instead (see getProfileFilesLocation).
 */
export const ENV_PROFILE_DIR = "ROAM_PROFILE_DIR";

/** A run's profile-scoped files dir and the shared agent dir it layers on. */
export interface ProfileFilesLocation {
	/** Holds settings.json, auth.json, models.json, model-input.json. */
	profileDir: string;
	/** Everything else — extensions, sessions, packages, the model store. */
	baseDir: string;
}

/**
 * settings.json keys that are profile-scoped: stored in the profile's
 * settings.json and never written to the base agent settings.json.
 * `enabledModels` belongs here because the model scope is derived from the
 * profile's declared models: a profile that does not own the key would let a
 * stale base-layer scope (left behind by an earlier profile) outrank its
 * `defaultModel` at startup — pi's initial model selection prefers the first
 * scoped model over the saved default.
 * Mirrored in packages/hub/src/types.ts (PROFILE_SETTINGS_KEYS /
 * isProfileScopedSettingsKey) — hub is dependency-free so the two must be
 * kept in sync manually.
 */
export const PROFILE_SETTINGS_KEYS: readonly string[] = [
	"defaultProvider",
	"defaultModel",
	"defaultThinkingLevel",
	"enabledModels",
];

/** True when a settings key is profile-scoped (routed to the profile layer, never the base). */
export function isProfileScopedSettingsKey(key: string): boolean {
	return PROFILE_SETTINGS_KEYS.includes(key);
}

/**
 * Directory where hub materializes profile agent dirs, mirroring
 * packages/hub/src/config.ts (PI_HUB_DIR wins, else PI_HUB_PI_DIR or ~/.pi
 * with "pi-hub/profiles" appended). Kept in sync manually — hub is
 * dependency-free and this package must not import it.
 */
export function getProfileDirsDir(): string {
	const hubDir = process.env.PI_HUB_DIR;
	if (hubDir) return join(resolvePath(hubDir), "profiles");
	const piDir = process.env.PI_HUB_PI_DIR || join(homedir(), CONFIG_DIR_NAME);
	return join(resolvePath(piDir), "pi-hub", "profiles");
}

/** The hub profile name when `agentDir` is a materialized profile dir (direct child of the profiles root), else undefined. */
export function hubProfileNameFor(agentDir: string): string | undefined {
	const rel = relative(getProfileDirsDir(), resolvePath(agentDir));
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || rel.includes(sep)) return undefined;
	return rel;
}

/**
 * The base (non-profile) agent dir that `agentDir` layers on top of, or
 * undefined when layering is inactive for it. Resolution order:
 * 1. ROAM_BASE_AGENT_DIR recorded by roam — authoritative, and the only
 *    way to keep an externally chosen base dir that the profile override hid.
 *    A marker that names a profile dir itself is not a base: the profile would
 *    get a session store and base settings of its own, so the marker is
 *    ignored and the fallbacks below apply.
 * 2. Auto-detection: an agent dir that is itself a hub profile dir always
 *    layers, with the base being PI_CODING_AGENT_DIR when it points elsewhere
 *    and the plain default agent dir otherwise. This gives the roam-sdk
 *    (and any process pointed at a profile dir manually) roam's behavior
 *    without the marker env.
 *
 * Every profile of an install therefore resolves to one base agent dir, and
 * with it one session store: no profile ever owns `<profile>/sessions`.
 */
export function getBaseAgentDir(agentDir?: string): string | undefined {
	const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());
	const envDir = process.env[ENV_BASE_AGENT_DIR];
	if (envDir) {
		const base = resolvePath(envDir);
		// A marker naming a profile dir is not a base (see above); one naming the
		// agent dir itself says only that nothing sits above it.
		if (!hubProfileNameFor(base) && base !== resolvedAgentDir) return base;
	}
	if (!hubProfileNameFor(resolvedAgentDir)) return undefined;
	const envAgentDir = process.env[ENV_AGENT_DIR];
	if (envAgentDir) {
		const external = resolvePath(envAgentDir);
		if (external !== resolvedAgentDir) return external;
	}
	// Same default the hub uses for its source agent dir (PI_HUB_PI_DIR wins),
	// so relocating profiles also relocates the base layer.
	const piDir = process.env.PI_HUB_PI_DIR;
	if (piDir) return join(resolvePath(piDir), "agent");
	return join(homedir(), CONFIG_DIR_NAME, "agent");
}

/**
 * Where a run's profile-scoped files live, or undefined for plain pi.
 *
 * Resolution: an `agentDir` that is itself a hub profile dir is the profile, and
 * the shared dir is what it layers on (getBaseAgentDir); otherwise
 * ROAM_PROFILE_DIR names the profile and the agent dir is already shared.
 */
export function getProfileFilesLocation(agentDir?: string): ProfileFilesLocation | undefined {
	const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());
	const layeredBase = getBaseAgentDir(resolvedAgentDir);
	if (layeredBase) return { profileDir: resolvedAgentDir, baseDir: layeredBase };
	const envProfile = process.env[ENV_PROFILE_DIR]?.trim();
	if (!envProfile) return undefined;
	const profileDir = resolvePath(envProfile);
	// Only a real hub profile dir may move auth/models: a marker naming anything
	// else would silently relocate credentials to an arbitrary directory.
	if (!hubProfileNameFor(profileDir) || profileDir === resolvedAgentDir) return undefined;
	return { profileDir, baseDir: resolvedAgentDir };
}

/** The profile's auth.json, or the agent dir's own when no profile is active. */
export function getProfileAuthPath(agentDir?: string): string {
	const location = getProfileFilesLocation(agentDir);
	return join(location ? location.profileDir : resolvePath(agentDir ?? getAgentDir()), "auth.json");
}

/** The profile's models.json, or the agent dir's own when no profile is active. */
export function getProfileModelsPath(agentDir?: string): string {
	const location = getProfileFilesLocation(agentDir);
	return join(location ? location.profileDir : resolvePath(agentDir ?? getAgentDir()), "models.json");
}

/**
 * Model-store (catalog cache) path: always the shared agent dir. The store is
 * machine-wide provider metadata, not a profile setting, so every profile reads
 * one cache instead of forking it next to its models.json.
 */
export function getProfileModelsStorePath(agentDir?: string): string {
	const location = getProfileFilesLocation(agentDir);
	return join(location ? location.baseDir : resolvePath(agentDir ?? getAgentDir()), "models-store.json");
}

/** The profile's settings.json, or undefined when no profile is active. */
export function getProfileSettingsPath(agentDir?: string): string | undefined {
	const location = getProfileFilesLocation(agentDir);
	return location ? join(location.profileDir, "settings.json") : undefined;
}

/** settings.json path of the base agent dir for `agentDir`, or undefined when layering is inactive. */
export function getBaseSettingsPath(agentDir?: string): string | undefined {
	const baseDir = getBaseAgentDir(agentDir);
	return baseDir ? join(baseDir, "settings.json") : undefined;
}

/**
 * The agent dir whose `sessions` child is this process's session store: the hub
 * base agent dir when running under a materialized profile, else the agent dir
 * itself. Sessions are shared storage — a profile holds settings, credentials and
 * package checkouts, never its own history — so the `--<cwd>--` partition tree
 * lives here and every profile reads and writes the same one. `agentDir` is per
 * call: one process can serve several profiles (a desktop host opens a tab per
 * profile), and the environment only names the default. The
 * `getDefaultSessionDir` export of ./session-manager.ts resolves partitions from
 * here, so callers (plus-api, `/cd`) need no store path of their own.
 */
export function getSessionsAgentDir(agentDir?: string): string {
	return getBaseAgentDir(agentDir) ?? agentDir ?? getAgentDir();
}

/**
 * Root of the session store. Precedence, stated once: an explicit session dir
 * wins (`--session-dir` reaches the session APIs as an argument, so here only
 * the process-wide environment form is read); otherwise the store is
 * `<sessions agent dir>/sessions`. Never a symlink: hub used to link `sessions`
 * into every profile dir, and re-linking it raced with already-running agents
 * (ENOENT on their append-only writes).
 */
export function getSessionsRootDir(agentDir?: string): string {
	const explicit = process.env[ENV_SESSION_DIR]?.trim();
	if (explicit) return resolvePath(explicit);
	return join(getSessionsAgentDir(agentDir), "sessions");
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep merge JSON objects: overrides win, nested objects merge recursively, arrays/scalars replace. */
export function deepMergeSettingObjects(
	base: Record<string, unknown>,
	overrides: Record<string, unknown>,
): Record<string, unknown> {
	const result = { ...base };
	for (const key of Object.keys(overrides)) {
		const value = overrides[key];
		if (value === undefined) continue;
		const existing = result[key];
		result[key] =
			isMergeableObject(existing) && isMergeableObject(value) ? deepMergeSettingObjects(existing, value) : value;
	}
	return result;
}

/** Parse a settings.json file; missing or unparseable files read as {}. */
export function readSettingsFileObject(path: string): Record<string, unknown> {
	try {
		if (!existsSync(path)) return {};
		const parsed: unknown = JSON.parse(stripBom(readFileSync(path, "utf-8")));
		return isMergeableObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * Raw effective global settings for an agent dir: base agent settings deep-merged
 * with the profile file (profile wins). For consumers that read settings.json
 * directly instead of going through the layered SettingsManager.
 */
export function readLayeredGlobalSettings(agentDir: string): Record<string, unknown> {
	const profile = readSettingsFileObject(join(agentDir, "settings.json"));
	const baseDir = getBaseAgentDir(agentDir);
	if (!baseDir || baseDir === resolvePath(agentDir)) return profile;
	return deepMergeSettingObjects(readSettingsFileObject(join(baseDir, "settings.json")), profile);
}
