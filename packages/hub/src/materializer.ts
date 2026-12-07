import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR, AGENT_SETTINGS_FILE, PI_SETTINGS_FILE, PROFILE_DIRS_DIR, readJson, writeJson } from "./config.ts";
import * as logger from "./logger.ts";
import {
	type AgentSettingsData,
	type AuthData,
	type CustomModel,
	isProfileScopedSettingsKey,
	type ModelsFileData,
	modelId,
	PROFILE_SETTINGS_KEYS,
	type Profile,
} from "./types.ts";

// Directories/files shared from the source agent dir into every profile dir.
// Dirs are symlinked so user edits (extensions, skills, themes, prompts) stay
// live, and so nothing a profile writes can hide from the other profiles.
// Files are shared the same way; mcp.json/mcp-auth.json are shared so every
// profile sees the same MCP servers and OAuth credentials (a profile-local
// copy would make /mcp and `pi mcp` show different servers depending on which
// profile launched).
//
// A profile isolates SETTINGS ONLY (name, url, key, models/provider — see
// types.ts PROFILE_SETTINGS_KEYS): everything else a pi run reads or writes —
// instructions, memory, tasks, sub-agent types, themes, tools, shell shims,
// package checkouts, MCP config — belongs to the machine and lives in the
// source agent dir, shared by every profile.
//
// `sessions` and `plans` are deliberately absent: their paths are owned by the
// plus overlay, which resolves them to the source agent dir itself, so a link
// here would only be indirection over a path that never diverges (see
// relocateProfileSessions and MIGRATED_STATE_DIRS).
const SHARED_DIR_LINKS = [
	"extensions",
	"skills",
	"npm",
	"themes",
	"prompts",
	"tools",
	"bin",
	"git",
	"agents",
	"memory",
	"tasks",
];
const SHARED_FILE_LINKS = [
	"AGENTS.md",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
	"models-store.json",
	"mcp.json",
	"mcp-auth.json",
	"keybindings.json",
	"trust.json",
];

// State that older hub builds isolated per profile, drained into the source
// agent dir before the dir is replaced by a link (see adoptProfileState).
// `plans` is not linked afterwards — plus resolves it to the source dir — so it
// is drained and removed instead of shared.
const MIGRATED_STATE_DIRS = ["memory", "tasks", "agents", "plans"];

// Per-profile record of the `packages` array last written into the profile's
// settings.json. Three-way merge anchor for the pre-layering era, when pi
// persisted `packages` into the profile copy and only synced it to the source
// at process exit: if the profile copy diverged from the snapshot at
// materialization, adopt the edit into the source before the settings rebuild
// prunes it. Under runtime layering (see packages/plus profile-settings)
// `packages` is a general key written straight to the agent settings, so this
// only matters for copies baked before the switch.
const PACKAGES_SNAPSHOT_FILE = "packages.snapshot.json";

export function profileDirFor(name: string): string {
	return path.join(PROFILE_DIRS_DIR, name);
}

function readSourceSettings(): AgentSettingsData {
	return fs.existsSync(AGENT_SETTINGS_FILE) ? readJson<AgentSettingsData>(AGENT_SETTINGS_FILE) : {};
}

/**
 * Provider used to key auth.json / models.json when the profile has no explicit
 * provider: profile.provider, then a "provider/model" id prefix, then the
 * user's defaultProvider from their agent settings.
 */
export function resolveEffectiveProvider(profile: Profile, settings: AgentSettingsData): string | undefined {
	if (profile.provider) return profile.provider;
	const models = profile.models || (profile.model ? [profile.model] : []);
	const first = models[0] ? modelId(models[0]) : undefined;
	if (first?.includes("/")) return first.split("/")[0];
	return settings.defaultProvider;
}

/**
 * Write <dir>/auth.json with the profile's api_key entry (mode 0600).
 * Other providers' entries already in the file are preserved so a profile dir
 * keeps working if the user hand-edits it. When the profile has no token the
 * file is left untouched: it may hold credentials written by a provider login
 * (`profile add <name> -p <provider>`, stored as OAuth entries) or refreshed by
 * pi at runtime, and materialization runs on every launch — deleting the file
 * there would wipe them.
 */
export function writeAuthFile(dir: string, profile: Profile): void {
	const file = path.join(dir, "auth.json");
	if (!profile.token) return;
	const provider = resolveEffectiveProvider(profile, readSourceSettings());
	if (!provider) {
		console.error(
			"Warning: profile has a token but no provider could be determined " +
				"(no -p flag, no provider/model id, no defaultProvider in agent settings). " +
				"auth.json was not written; pi will not find this token.",
		);
		return;
	}
	const auth: AuthData = fs.existsSync(file) ? readJson<AuthData>(file) : {};
	auth[provider] = { type: "api_key", key: profile.token };
	writeJson(file, auth, 0o600);
	logger.debug(`writeAuthFile: wrote ${file}`);
}

/**
 * Write <dir>/settings.json: the profile layer of the runtime settings
 * stack. pi now reads the agent settings.json live underneath this file
 * (deep-merged, profile wins — see PROFILE_SETTINGS_KEYS in types.ts and the
 * layering wrapper in packages/plus/src/coding-agent/core/settings-manager.ts),
 * so the profile file carries ONLY profile-scoped content:
 *
 * - `defaultProvider`/`defaultModel`/`defaultThinkingLevel` as persisted by pi
 *   at runtime under the profile (pi's write routing keeps them here), then
 *   overridden by the profile's dedicated fields / `settings` map for their own
 *   keys (a `thinking` declaration is re-applied on every materialization);
 * - every key declared in `profile.settings` (a `null` deletes it, so a profile
 *   can drop a key inherited from the agent settings);
 * - the `skills` insurance from the outer ~/.pi/settings.json when neither
 *   layer defines skills (running from $HOME would otherwise expose it as a
 *   project file and PI_CODING_AGENT_DIR isolation hides it).
 *
 * Legacy profile copies baked from the agent settings (general keys like
 * theme/hooks/packages that earlier materializations wrote here, or that pi
 * wrote before runtime layering existed) are pruned: each pruned key moves
 * into the agent settings.json when that file lacks it, and is dropped when it
 * has one (the agent file is the live general store now). `packages` edits made
 * under a profile are no longer lost by pruning: adoptDivergedPackages has
 * already synced them into the source at this point, and newer `packages`
 * writes go straight to the agent settings.
 */
export function writeSettingsFile(dir: string, profile: Profile): void {
	const profileSettingsFile = path.join(dir, "settings.json");

	// Nested materialization while a profile is already active (PI_CODING_AGENT_DIR
	// points at a profile dir): the "source" layer would be the profile file itself,
	// so pruning general keys would drop them with no real base to migrate into.
	// Rewrite in place preserving every existing key, refreshing only the declared
	// overrides/fields (mirrors the pre-layering behavior; same guard as
	// refreshSharedLinks).
	if (fs.existsSync(profileSettingsFile) && path.resolve(AGENT_DIR) === path.resolve(dir)) {
		let existingNested: AgentSettingsData;
		try {
			existingNested = readJson<AgentSettingsData>(profileSettingsFile);
		} catch (err) {
			logger.warn(`writeSettingsFile: could not read existing ${profileSettingsFile}, regenerating`, err);
			existingNested = {};
		}
		applyProfileOverrides(existingNested, profile);
		writeJson(profileSettingsFile, existingNested);
		logger.debug(`writeSettingsFile: rewrote nested profile copy ${profileSettingsFile}`);
		return;
	}

	const source = readSourceSettings();

	// Prune/migration pass over the existing profile file, before rebuilding it.
	let existing: AgentSettingsData = {};
	if (fs.existsSync(profileSettingsFile)) {
		try {
			existing = readJson<AgentSettingsData>(profileSettingsFile);
		} catch (err) {
			logger.warn(`writeSettingsFile: could not read existing ${profileSettingsFile}, regenerating`, err);
		}
	}
	let sourceDirty = false;
	for (const [key, value] of Object.entries(existing)) {
		if (isProfileScopedSettingsKey(key) || value === undefined) continue;
		if (profile.settings && key in profile.settings) continue; // re-declared below; not stale
		if (source[key] === undefined) {
			source[key] = value;
			sourceDirty = true;
			logger.debug(`writeSettingsFile: migrated general key "${key}" into ${AGENT_SETTINGS_FILE}`);
		}
	}
	if (sourceDirty) {
		writeJson(AGENT_SETTINGS_FILE, source);
		logger.debug(
			`writeSettingsFile: pruned general keys from the profile copy, migrated into ${AGENT_SETTINGS_FILE}`,
		);
	}

	const settings: AgentSettingsData = {};

	// Profile-scoped state pi persisted in this file across sessions.
	for (const key of PROFILE_SETTINGS_KEYS) {
		if (existing[key] !== undefined) settings[key] = existing[key];
	}

	// Insurance: if the outer ~/.pi/settings.json defines skills and neither
	// settings layer does, carry it over.
	if (source.skills === undefined && settings.skills === undefined && fs.existsSync(PI_SETTINGS_FILE)) {
		const outer = readJson<AgentSettingsData>(PI_SETTINGS_FILE);
		if (outer.skills !== undefined) {
			settings.skills = outer.skills;
		}
	}

	applyProfileOverrides(settings, profile);

	writeJson(profileSettingsFile, settings);
	logger.debug(`writeSettingsFile: wrote ${profileSettingsFile}`);
}

/** Apply the profile's `settings` overrides (null deletes) and the dedicated provider/model/thinking fields. */
function applyProfileOverrides(settings: AgentSettingsData, profile: Profile): void {
	if (profile.settings) {
		for (const [key, value] of Object.entries(profile.settings)) {
			if (value === null) {
				delete settings[key];
			} else {
				settings[key] = value;
			}
		}
	}

	const models = profile.models || (profile.model ? [profile.model] : []);
	const modelIds = models.map(modelId);
	// `model` is the profile's declared default; `models[0]` is the hub-managed
	// mirror (setProfileDefaultModel keeps them in sync). A host editing the
	// list directly can leave the two inconsistent — trust the declared
	// default when it's one of the models, rather than silently promoting a
	// list head that may not even resolve (which drops the session onto the
	// provider's built-in model). Otherwise position 1 still wins.
	const defaultModel = profile.model && modelIds.includes(profile.model) ? profile.model : modelIds[0];
	if (profile.provider) settings.defaultProvider = profile.provider;
	if (defaultModel) settings.defaultModel = defaultModel;
	if (profile.thinking) settings.defaultThinkingLevel = profile.thinking;
	// pi's model scope setting (same format as --models): scopes the model
	// selector / cycling to exactly the profile's models — a multi-model
	// profile would otherwise expose only defaultModel to the session.
	// Unknown ids stay listed as unavailable, matching the TUI. A single-model
	// profile declares its one model as the scope too: pi's initial model
	// selection prefers the first scoped model over defaultModel, so omitting
	// the key would let a stale agent-layer `enabledModels` (e.g. left behind
	// by an earlier multi-model profile) silently replace this profile's
	// default. A profile with no declared models writes nothing.
	if (profile.settings?.enabledModels === undefined) {
		if (models.length > 0) settings.enabledModels = [...modelIds];
		else delete settings.enabledModels;
	}
}

/**
 * Write <dir>/models.json with the profile's provider overrides: the baseUrl
 * redirect and any custom model definitions (models not in pi's built-in
 * catalog). pi reads this even for built-in providers and reloads it live —
 * the only way to redirect providers (e.g. kimi-coding) that have no
 * *_BASE_URL env var. Custom models need the same file: written verbatim into
 * `providers.<provider>.models`, pi applies its defaults (contextWindow 128000,
 * maxTokens 16384) and inherits the API dialect from the provider. Deleted
 * when the profile has neither a url nor custom models.
 */
export function writeModelsFile(dir: string, profile: Profile): void {
	const file = path.join(dir, "models.json");
	const customModels = (profile.models || []).filter((m): m is CustomModel => typeof m !== "string");
	const entry: { baseUrl?: string; models?: CustomModel[] } = {};
	if (profile.url) entry.baseUrl = profile.url;
	if (customModels.length > 0) entry.models = customModels;
	if (Object.keys(entry).length === 0) {
		fs.rmSync(file, { force: true });
		return;
	}
	const provider = resolveEffectiveProvider(profile, readSourceSettings());
	if (!provider) {
		console.error(
			"Warning: profile has a url or custom models but no provider could be determined " +
				"(no -p flag, no provider/model id, no defaultProvider in agent settings). " +
				"models.json was not written.",
		);
		return;
	}
	const data: ModelsFileData = { providers: { [provider]: entry } };
	writeJson(file, data);
	logger.debug(`writeModelsFile: wrote ${file}`);
}

/** Whether `p` exists and is a symlink (or Windows junction) rather than real content. */
function isLinkEntry(p: string): boolean {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Whether the profile-side path already shares the source: a link pointing at
 * `target`, or (for files) a hardlink onto the same inode left by an earlier
 * fallback. Checked before anything is removed, so a correct link survives
 * every re-materialization untouched — that is what keeps concurrent pi
 * processes from losing the path mid-refresh.
 */
function isAlreadyShared(linkPath: string, target: string, isDir: boolean): boolean {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(linkPath);
	} catch {
		return false;
	}
	if (stat.isSymbolicLink()) {
		try {
			// Compare link text, not realpath: a link chained through another
			// profile's dir resolves to the same content today but dangles the
			// moment that profile is removed, so it counts as stale and gets
			// pointed straight at the source. Under a nested launch the source IS
			// that profile's dir, so the chain it just built is left alone.
			return samePath(path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath)), target);
		} catch {
			return false;
		}
	}
	if (!isDir && stat.isFile()) {
		try {
			const source = fs.statSync(target);
			return stat.ino === source.ino && stat.dev === source.dev;
		} catch {
			return false; // nothing shared to compare against
		}
	}
	return false;
}

/** Compare paths with the slack junction readlinks come with (separators, case, `\\?\`). */
function samePath(a: string, b: string): boolean {
	const normalize = (p: string): string => {
		let out = path.resolve(p).replace(/[\\/]+$/, "");
		if (process.platform === "win32") out = out.replace(/^\\\\[?.]\\/, "").toLowerCase();
		return out;
	};
	return normalize(a) === normalize(b);
}

/**
 * Make room for a fresh link by clearing real content at the link path,
 * adopting it into the source when there is nothing to share yet. A symlink —
 * even one pointing at the wrong place — is left in place for
 * `createSharedLink` to replace by rename, so the path never disappears.
 */
function removeStaleContent(linkPath: string, target: string): void {
	try {
		const stat = fs.lstatSync(linkPath);
		if (stat.isSymbolicLink()) {
			return;
		} else if (stat.isFile()) {
			if (!fs.existsSync(target)) {
				// Profile-only content with no shared source: written while no link
				// existed (fresh machine, source not yet created). Here the profile
				// copy IS the canonical content — move it into place instead of
				// deleting it (mirrors the dir adoption below), so e.g. an mcp.json
				// first created under a profile is preserved and shared.
				logger.info(`refreshSharedLinks: adopting profile-only file into source: ${linkPath} -> ${target}`);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.renameSync(linkPath, target);
				return;
			}
			// Stale copy fallback from a previous run (symlink/hardlink failed):
			// the canonical content lives in the source we're about to link.
			fs.rmSync(linkPath, { force: true });
		} else if (stat.isDirectory()) {
			if (!fs.existsSync(target)) {
				// A real dir with no shared source: content was written while no
				// link existed (fresh machine, source not yet created at first
				// materialization). Here the profile copy IS the canonical
				// content — move it into place instead of deleting it, then link.
				logger.info(`refreshSharedLinks: adopting profile-only dir into source: ${linkPath} -> ${target}`);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.renameSync(linkPath, target);
				return;
			}
			// Stale copy fallback from a previous run. Leaving it would make every
			// future run hit EEXIST on the symlink and fall back to copying the whole
			// source dir again — and the stale copy would shadow the shared source.
			// The canonical content lives in the source we're about to link.
			logger.info(`refreshSharedLinks: replacing copied dir with link: ${linkPath}`);
			fs.rmSync(linkPath, { recursive: true, force: true });
		}
	} catch {
		// does not exist
	}
}

/**
 * Point `linkPath` at `target` with a symlink, replacing whatever link is
 * there atomically: the new link is created under a temp name in the same dir
 * and renamed onto the final path. rename(2) swaps the directory entry without
 * ever leaving it absent, so a concurrent pi process sees either the old link
 * or the new one — unlink-then-symlink used to open a window in which another
 * launch's `sessions` path did not exist, surfacing as `ENOENT: ... open
 * <profile>/sessions/--proj--/<session>.jsonl` in a running agent.
 * Returns the last error when the OS refused the link, undefined on success.
 */
function createSharedLink(target: string, linkPath: string, isDir: boolean): Error | undefined {
	const tmpPath = `${linkPath}.link-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
	try {
		fs.symlinkSync(target, tmpPath, isDir ? "junction" : "file");
		try {
			fs.renameSync(tmpPath, linkPath);
		} catch (err) {
			// Windows refuses to rename onto an existing junction. Drop the old link
			// — only the link, never the content it points at — and retry; POSIX
			// never reaches here since its rename replaces the symlink outright.
			if (!isLinkEntry(linkPath)) throw err;
			fs.unlinkSync(linkPath);
			fs.renameSync(tmpPath, linkPath);
		}
		return undefined;
	} catch (err) {
		return err instanceof Error ? err : new Error(String(err));
	} finally {
		fs.rmSync(tmpPath, { force: true });
	}
}

function linkOrCopy(target: string, linkPath: string, isDir: boolean): void {
	if (isAlreadyShared(linkPath, target, isDir)) return;
	removeStaleContent(linkPath, target);
	if (!fs.existsSync(target)) {
		if (!isDir) return; // nothing to share yet — a file link would dangle
		// Fresh machine: the source dir may not exist at first materialization.
		// Create it so the link is never dangling (a junction/symlink whose
		// target is missing breaks later mkdir-through-link, e.g. the first
		// session's getDefaultSessionDir) — without this, everything the
		// profile writes diverges into a private profile dir the source-side
		// SessionManager.listAll() never sees.
		fs.mkdirSync(target, { recursive: true });
	}
	const linkError = createSharedLink(target, linkPath, isDir);
	if (!linkError) return;
	// Links unavailable: no content may sit at the final path for the fallbacks
	// below to write through, and the temp link is already gone.
	if (isLinkEntry(linkPath)) fs.unlinkSync(linkPath);
	if (!isDir) {
		// Windows file symlinks need privileges most users lack. A hardlink
		// needs none (same volume — profile dirs always live under PI_DIR
		// alongside the source) and still keeps edits live: upstream pi writes
		// these files in place, so writes through one path land in the shared
		// inode.
		try {
			fs.linkSync(target, linkPath);
			return;
		} catch {
			// fall through to the copy fallback
		}
	}
	logger.warn(`Symlink failed for ${target}, falling back to copy`, linkError);
	if (isDir) {
		fs.cpSync(target, linkPath, { recursive: true });
	} else {
		fs.copyFileSync(target, linkPath);
	}
}

/** (Re)create symlinks from a profile dir into the source agent dir. */
export function refreshSharedLinks(dir: string): void {
	// Never-materialized profile: nothing to repair, and linking anyway would
	// create the dir (via the copy fallback) for a profile this machine has never
	// used.
	if (!fs.existsSync(dir)) return;
	// Transcript storage is cleared before anything else, and even when the link
	// repair below is skipped: under a nested launch the profile being refreshed is
	// hub's own source dir, which is exactly where an older hub left a `sessions`
	// link that has to go.
	relocateProfileSessions(dir);
	// Nested launch under a materialized profile (PI_CODING_AGENT_DIR already
	// points at the profile dir, so AGENT_DIR === dir): never link the dir to
	// itself. removeStaleContent would treat the real content (e.g. extensions) as a
	// stale copy and delete it out from under the parent process.
	if (path.resolve(AGENT_DIR) === path.resolve(dir)) return;
	migrateProfileOnlyState(dir);
	for (const name of SHARED_DIR_LINKS) {
		linkOrCopy(path.join(AGENT_DIR, name), path.join(dir, name), true);
	}
	for (const name of SHARED_FILE_LINKS) {
		linkOrCopy(path.join(AGENT_DIR, name), path.join(dir, name), false);
	}
}

/**
 * The directory session transcripts belong to. Usually hub's source agent dir;
 * under a nested launch (`pi --as x -- hub run y`) `PI_CODING_AGENT_DIR` names the
 * active profile instead, and plus-cli leaves the install's dir in
 * ROAM_BASE_AGENT_DIR, which is where the sessions of every profile of one install
 * live (the same rule the plus overlay resolves by). Reads the variable the way
 * plus does: trimmed, ignored when empty.
 */
function sessionStoreDir(): string {
	const base = process.env["ROAM_BASE_AGENT_DIR"]?.trim();
	return base ? path.resolve(base) : AGENT_DIR;
}

/**
 * Clear the profile-side `sessions` path left by the versions that linked it.
 * Sessions live in the install's agent dir and the CLI resolves them there, so a
 * link is only indirection over a path every profile launch rewrites. A link that
 * reaches the store is unlinked, direct or chained through another profile's
 * link (chain profiles pointed at their parent): its content stays where it is,
 * and leaving it would dangle when the parent's link goes. A link to some other
 * store is the user's choice and stays. A real dir — a copy fallback, or
 * transcripts written before the move — is adopted into the store entry by
 * entry: only names the store does not have are moved, and the dir is kept when
 * something is left behind, so a conflict can never lose a transcript.
 */
export function relocateProfileSessions(dir: string): void {
	const target = path.join(sessionStoreDir(), "sessions");
	// The dir *is* the shared store (a nested launch pins PI_CODING_AGENT_DIR here):
	// nothing to relocate, and every entry would collide with itself.
	if (samePath(dir, path.dirname(target))) return;
	const sessionsPath = path.join(dir, "sessions");
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(sessionsPath);
	} catch {
		return;
	}
	if (stat.isSymbolicLink()) {
		let resolved: string | undefined;
		try {
			resolved = fs.realpathSync(sessionsPath);
		} catch {
			resolved = undefined; // dangling: the store it named no longer exists
		}
		// Compared through symlinks on both sides: a profile may chain onto the store
		// via another profile's link, and the store path itself can sit behind a
		// symlinked volume (`/var` on macOS, so a raw resolve would never match).
		let store = target;
		if (resolved !== undefined) {
			try {
				store = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
			} catch {
				store = target;
			}
		}
		if (resolved !== undefined && !samePath(resolved, store)) {
			logger.warn(
				`relocateProfileSessions: ${sessionsPath} links outside the source agent dir, leaving it in place`,
			);
			return;
		}
		fs.unlinkSync(sessionsPath);
		logger.info(`relocateProfileSessions: removed the sessions link ${sessionsPath}`);
		return;
	}
	if (!stat.isDirectory()) return; // something else named `sessions`: not ours to move
	const entries = fs.readdirSync(sessionsPath);
	if (entries.length === 0) {
		fs.rmdirSync(sessionsPath);
		return;
	}
	fs.mkdirSync(target, { recursive: true });
	const left = adoptTree(sessionsPath, target);
	for (const entry of left) {
		logger.warn(
			`relocateProfileSessions: ${path.join(target, entry)} already exists, leaving the profile copy behind`,
		);
	}
	// Everything moved: drop the profile-side dir so the next launch (and the
	// session picker) sees no sessions path here at all. Where a copy was left
	// behind the dir stays, with its content, for the user to merge.
	if (fs.existsSync(sessionsPath) && fs.readdirSync(sessionsPath).length === 0) fs.rmdirSync(sessionsPath);
}

/**
 * Move everything under `from` into `to`, never overwriting: an entry the
 * destination lacks is moved whole, and an entry both sides have is merged when
 * both are directories, so a partition that exists on both sides cannot hide
 * the other side's transcripts (moving per partition instead of per file was
 * how sessions dated after an earlier partial move became invisible). Returns
 * the relative paths left behind — conflicts, and moves the OS refused (a
 * different volume) — so the caller keeps that content instead of deleting it.
 */
function adoptTree(from: string, to: string): string[] {
	fs.mkdirSync(to, { recursive: true });
	const left: string[] = [];
	for (const entry of fs.readdirSync(from)) {
		const source = path.join(from, entry);
		const target = path.join(to, entry);
		let sourceStat: fs.Stats;
		try {
			sourceStat = fs.lstatSync(source);
		} catch {
			continue; // vanished under us (a concurrent pi process)
		}
		let targetStat: fs.Stats | undefined;
		try {
			targetStat = fs.lstatSync(target);
		} catch {
			targetStat = undefined;
		}
		if (targetStat?.isDirectory() && sourceStat.isDirectory()) {
			for (const child of adoptTree(source, target)) left.push(path.join(entry, child));
			continue;
		}
		if (targetStat) {
			left.push(entry);
			continue;
		}
		try {
			fs.renameSync(source, target);
			logger.info(`adoptTree: adopted ${source} -> ${target}`);
		} catch (err) {
			left.push(entry);
			logger.warn(`adoptTree: could not move ${source} (${(err as Error).message}); it stays in ${from}`);
		}
	}
	// Leave no empty shell behind: a fully drained source dir is what lets the
	// caller drop the profile-side path altogether.
	if (left.length === 0 && fs.readdirSync(from).length === 0) fs.rmdirSync(from);
	return left;
}

/**
 * Drain state older hub builds isolated per profile into the source agent dir,
 * before `refreshSharedLinks` replaces each per-profile path with a link. Runs
 * only for a materialized profile dir that is not the source itself (the
 * caller already returned in the nested case), so both sides can hold real
 * content and nothing may be dropped: dirs are merged entry by entry through
 * adoptTree, trust decisions are unioned, and a file the source lacks is
 * adopted whole (removeStaleContent would otherwise delete it as a stale copy).
 */
function migrateProfileOnlyState(dir: string): void {
	for (const name of MIGRATED_STATE_DIRS) {
		const from = path.join(dir, name);
		const to = path.join(AGENT_DIR, name);
		if (!fs.existsSync(from)) continue;
		if (isLinkEntry(from)) continue; // already shared
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(from);
		} catch {
			continue;
		}
		if (!stat.isDirectory()) continue; // something else named like a store: not ours to move
		// A drained dir is already gone; an empty one still has to stop looking like
		// profile state (`plans` has no link to take the path over).
		if (fs.readdirSync(from).length === 0) {
			fs.rmdirSync(from);
			continue;
		}
		const left = adoptTree(from, to);
		for (const entry of left) {
			logger.warn(
				`migrateProfileOnlyState: ${path.join(to, entry)} already exists, leaving the profile copy in ${from}`,
			);
		}
	}
	mergeTrustFile(path.join(dir, "trust.json"), path.join(AGENT_DIR, "trust.json"));
}

/**
 * Union a profile's trust.json decisions into the source file (source wins on a
 * conflict) so retiring the profile copy does not forget a project the user
 * trusted while running that profile. Malformed input on either side is
 * replaced by the other side's content: trust decisions are advisory, and a
 * parse error must not block materialization.
 */
function mergeTrustFile(profileFile: string, sourceFile: string): void {
	if (!fs.existsSync(profileFile) || isLinkEntry(profileFile)) return;
	const read = (file: string): Record<string, unknown> => {
		try {
			const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			return typeof data === "object" && data !== null && !Array.isArray(data)
				? (data as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	};
	const merged = { ...read(profileFile), ...read(sourceFile) };
	writeJson(sourceFile, merged, 0o600);
	logger.debug(`mergeTrustFile: unioned ${profileFile} into ${sourceFile}`);
}

/**
 * The `packages` list a settings file declares, or `null` when it declares
 * none. pi writes an explicit `[]` when the last package is removed, so an
 * absent key means the file never configured packages — never a removal.
 */
function packagesOf(settings: AgentSettingsData | undefined): unknown {
	return settings?.packages ?? null;
}

/**
 * Write the profile copy's `packages` array into the source agent settings.
 * Only needed to migrate copies baked before runtime settings layering (pi
 * writes `packages` to the agent settings directly now). Other keys in the
 * source file are left untouched, and a copy that declares no `packages` key
 * has no opinion on the shared list (see `packagesOf`). Returns true when the
 * source was changed.
 */
export function syncProfilePackagesToSource(profileDir: string): boolean {
	const profileSettingsPath = path.join(profileDir, "settings.json");
	if (!fs.existsSync(profileSettingsPath) || !fs.existsSync(AGENT_SETTINGS_FILE)) {
		return false;
	}
	let profileSettings: AgentSettingsData;
	let sourceSettings: AgentSettingsData;
	try {
		profileSettings = readJson<AgentSettingsData>(profileSettingsPath);
		sourceSettings = readJson<AgentSettingsData>(AGENT_SETTINGS_FILE);
	} catch (err) {
		logger.warn(`syncProfilePackagesToSource: could not read settings, skipping sync`, err);
		return false;
	}
	const declared = packagesOf(profileSettings);
	// An absent `packages` key is not "remove them all". Profile copies carry no
	// packages key (general keys live in the agent settings), and a legacy copy
	// without one never configured packages either, so writing that absence
	// through would delete the shared list (`pi install`s, the Packages pane).
	if (declared === null) {
		return false;
	}
	if (JSON.stringify(declared) === JSON.stringify(packagesOf(sourceSettings))) {
		return false;
	}
	sourceSettings.packages = declared;
	writeJson(AGENT_SETTINGS_FILE, sourceSettings);
	logger.debug(`syncProfilePackagesToSource: synced packages from ${profileSettingsPath} to ${AGENT_SETTINGS_FILE}`);
	return true;
}

/**
 * Adopt `packages` edits made under the profile into the source settings.
 * Compares the profile copy against the snapshot taken at the last
 * materialization: a divergence means pi (or the user) edited packages under
 * the profile before runtime layering and the process did not live long enough
 * to exit-sync. When the
 * snapshot is missing (first run after upgrade) nothing is adopted — the
 * snapshot is seeded after regeneration, from then on divergences are edits.
 */
function adoptDivergedPackages(dir: string): void {
	const profileSettingsPath = path.join(dir, "settings.json");
	const snapshotPath = path.join(dir, PACKAGES_SNAPSHOT_FILE);
	if (!fs.existsSync(profileSettingsPath) || !fs.existsSync(snapshotPath)) {
		return;
	}
	let profileSettings: AgentSettingsData;
	let snapshot: { packages?: unknown };
	try {
		profileSettings = readJson<AgentSettingsData>(profileSettingsPath);
		snapshot = readJson<{ packages?: unknown }>(snapshotPath);
	} catch (err) {
		logger.warn(`adoptDivergedPackages: could not read settings/snapshot, skipping adoption`, err);
		return;
	}
	const declared = packagesOf(profileSettings);
	// A copy that declares no packages has no edit to adopt (`syncProfilePackagesToSource`
	// would refuse it anyway); reporting a divergence here would only mislead the log.
	if (declared === null || JSON.stringify(declared) === JSON.stringify(snapshot.packages ?? null)) {
		return;
	}
	logger.info(`adoptDivergedPackages: profile packages diverged from snapshot, adopting into source`);
	syncProfilePackagesToSource(dir);
}

/** Seed the packages snapshot from the freshly materialized profile copy. */
function writePackagesSnapshot(dir: string): void {
	const profileSettingsPath = path.join(dir, "settings.json");
	let packages: unknown = null;
	try {
		if (fs.existsSync(profileSettingsPath)) {
			packages = packagesOf(readJson<AgentSettingsData>(profileSettingsPath));
		}
	} catch (err) {
		logger.warn(`writePackagesSnapshot: could not read ${profileSettingsPath}, snapshot not updated`, err);
		return;
	}
	writeJson(path.join(dir, PACKAGES_SNAPSHOT_FILE), { packages });
}

/**
 * Materialize (or refresh) the isolated agent dir for a profile and return its path.
 * Idempotent; called on every profile launch so it tracks the user's current
 * settings, auth, extensions and skills (sessions are shared storage under the
 * source agent dir, never linked: see relocateProfileSessions).
 */
export function materializeProfile(name: string, profile: Profile): string {
	const dir = profileDirFor(name);
	fs.mkdirSync(dir, { recursive: true });
	adoptDivergedPackages(dir);
	writeAuthFile(dir, profile);
	writeSettingsFile(dir, profile);
	writeModelsFile(dir, profile);
	refreshSharedLinks(dir);
	writePackagesSnapshot(dir);
	return dir;
}

/** Delete a profile's materialized dir. Symlinks are unlinked, never followed. */
export function removeProfileDir(name: string): void {
	const dir = profileDirFor(name);
	if (fs.existsSync(dir)) {
		// Transcripts that ended up inside the profile dir belong to the source
		// store: adopt them before the recursive delete.
		relocateProfileSessions(dir);
		fs.rmSync(dir, { recursive: true, force: true });
		logger.debug(`removeProfileDir: removed ${dir}`);
	}
}
