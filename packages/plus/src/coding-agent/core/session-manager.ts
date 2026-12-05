/**
 * roam overlay of the upstream session manager. Upstream packages are never
 * edited: transcript-format behavior (here, an `interactive` host-mode marker in
 * the session header) is layered onto the shared `SessionManager` class and wired
 * in through `loader/redirects.mjs`. Patching rather than subclassing because the
 * constructor is private and the runtime-frequented factories
 * (`create`/`open`/`continueRecent`/`forkFrom`) plus the list builders live inside
 * the upstream module, so a subclass would never be the class the runtime uses.
 * The redirect keeps both spellings on one module instance, so prototype/static
 * patches apply to every manager — including the ones `AgentSessionRuntime`
 * re-creates internally for `/new`, `/cd`, fork and clone. (Same precedent as
 * ./settings-manager.ts.)
 *
 * The marker: `SessionHeader.interactive === false` marks a transcript written by
 * a headless host — CLI print/rpc mode, or an SDK embed with no UI dialog
 * handlers — so user-facing history lists (`roam-desktop` sidebar, search) can
 * hide it. An absent flag means "pre-marker transcript, or a host that never
 * declares its mode (plain `pi`)" and stays visible. Hosts declare their mode
 * process-wide with `setDefaultSessionInteractive()` *before* creating any
 * session, because the session-replacing paths above carry no per-call option;
 * `NewSessionOptions.interactive` overrides for one manager.
 *
 * Consumers that need the behavior import this overlay (plus-api, plus-cli, the
 * cd extension). The read side only decorates the resolved `SessionInfo[]`;
 * hiding headless sessions belongs to the display layer through
 * `filterInteractiveSessions`, which the resume picker wrapper
 * (plus-cli/src/coding-agent/ui/session-selector.ts) applies to both the final
 * list and the upstream partial lists published while a scan is still running.
 * Filtering at the display layer is also why `--session <id>` and `-r <id>` keep
 * resolving a headless transcript: `resolveSessionPath` stays untouched.
 *
 * The overlay also owns the session-history management statics for embedding
 * hosts (`deleteSession` and `search` below): the Override Policy keeps upstream
 * packages pristine, so what began as upstream edits lives here instead, on the
 * same shared class.
 *
 * And it routes session storage. A hub profile holds settings, credentials and
 * package checkouts, never its own transcript history: sessions live in the
 * shared store under the base agent dir (see ./profile-settings.ts
 * getSessionsRootDir), in the same `--<cwd>--` partition layout upstream gives an
 * agent dir. hub no longer links `sessions` into profile dirs, so every session
 * directory upstream would derive from the profile's agent dir is redirected
 * here (`sessionsRouting` and the patched statics below); ./config.ts covers
 * upstream's own no-argument lookup, and the `getDefaultSessionDir` export below
 * covers hosts and extensions that compute the default themselves. A directory the
 * user chose outside that tree — `--session-dir`, the environment variable, or a
 * setting — is never rewritten; the variable does move the store these redirects
 * point at. The redirect is resolved per call from the directory a caller names,
 * not from this process's agent dir: one process can serve several profiles (a
 * desktop host opens a tab per profile), and only the environment names the
 * default.
 */

export * from "../../../../coding-agent/src/core/session-manager.ts";

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { getAgentDir } from "../../../../coding-agent/src/config.ts";
import type {
	NewSessionOptions,
	SessionHeader,
	SessionInfo,
	SessionListProgress,
} from "../../../../coding-agent/src/core/session-manager.ts";
import {
	SessionManager as UpstreamSessionManager,
	getDefaultSessionDir as upstreamGetDefaultSessionDir,
} from "../../../../coding-agent/src/core/session-manager.ts";
import { isPathWithin, pathsEqual, resolvePath } from "../../../../coding-agent/src/utils/paths.ts";
import { getSessionsRootDir, hubProfileNameFor } from "./profile-settings.ts";
import { stripLeadingSkillBlocks } from "./skill-block.ts";

/**
 * The upstream class with the roam statics visible to consumers of this
 * overlay. Same module instance and same object the redirects hand to upstream
 * code — only the static type is widened. The explicit export shadows the
 * star-exported name; the instance-side type still resolves through it.
 */
export const SessionManager: typeof UpstreamSessionManager & {
	/** Removes a persisted session transcript; see the static below. */
	deleteSession(filePath: string): boolean;
	/** Substring search over session history; see the static below. */
	search(
		query: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
} = UpstreamSessionManager as typeof UpstreamSessionManager & {
	deleteSession(filePath: string): boolean;
	search(
		query: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
};

/** The instance-side meaning of the shadowed name (unchanged upstream class). */
export type SessionManager = UpstreamSessionManager;

declare module "../../../../coding-agent/src/core/session-manager.ts" {
	interface SessionHeader {
		/**
		 * False when a headless host wrote this transcript (see the file header);
		 * undefined on pre-marker files. Additive optional field: the session
		 * format version is unchanged.
		 */
		interactive?: boolean;
	}
	interface NewSessionOptions {
		/** Per-session override of the process default; see the file header. */
		interactive?: boolean;
	}
	interface SessionInfo {
		/** Copied from the transcript header; undefined when unmarked. */
		interactive?: boolean;
	}
}

/** Process-wide host mode, consulted at header-write time. */
let defaultSessionInteractive = true;

/** Declare whether this process is a human-driven host. Call before any session
 *  is created: it stamps the header of every transcript written afterwards. */
export function setDefaultSessionInteractive(interactive: boolean): void {
	defaultSessionInteractive = interactive;
}

export function getDefaultSessionInteractive(): boolean {
	return defaultSessionInteractive;
}

/** The parts of SessionManager this overlay reaches (upstream privates). */
interface ManagerInternals {
	/** Upstream returns the live header object (or null), not a copy. */
	getHeader(): SessionHeader | null;
	/** Where `/new`, `/fork` and the next write land (upstream `private sessionDir`). */
	sessionDir: string;
	/** Set when upstream was handed a directory (upstream `private customSessionDir`). */
	customSessionDir?: string;
	getCwd(): string;
	getSessionDir(): string;
	getSessionFile(): string | undefined;
	/** Upstream private: the transcript path the next write goes to (derived from `sessionDir`). */
	sessionFile: string | undefined;
	/** True once this session's file has been written (upstream `private flushed`). */
	flushed?: boolean;
	/** Upstream private: serialize `fileEntries` over the session file. */
	_rewriteFile?: () => void;
}

function stampHeader(manager: ManagerInternals, options?: NewSessionOptions): void {
	const header = manager.getHeader();
	if (!header || header.interactive !== undefined) return;
	header.interactive = options?.interactive ?? getDefaultSessionInteractive();
	// `newSession()` writes nothing, so the stamp rides along on the first real
	// write. `createBranchedSession()` and `forkFrom()` can flush the header while
	// they run; re-serialize through upstream's own writer so the file matches the
	// in-memory entries. Safe because the transcript is append-only, the manager
	// holds every line of it, and this file was just created by this process.
	if (manager.flushed && manager.getSessionFile() && manager._rewriteFile) {
		manager._rewriteFile();
	}
}

const prototype = SessionManager.prototype as unknown as {
	newSession(options?: NewSessionOptions): string | undefined;
	createBranchedSession(leafId: string): string | undefined;
};

const upstreamNewSession = prototype.newSession;
prototype.newSession = function (this: ManagerInternals, options?: NewSessionOptions): string | undefined {
	const sessionFile = upstreamNewSession.call(this, options);
	stampHeader(this, options);
	return sessionFile;
};

const upstreamCreateBranchedSession = prototype.createBranchedSession;
prototype.createBranchedSession = function (this: ManagerInternals, leafId: string): string | undefined {
	const sessionFile = upstreamCreateBranchedSession.call(this, leafId);
	// No options reach a branch: the host driving this process decides visibility.
	stampHeader(this);
	return sessionFile;
};

/** The session store redirection, or undefined when there is nothing to redirect. */
interface SessionsRouting {
	/** The agent dir's own `sessions` root (the profile dir, under hub). */
	readonly from: string;
	/** The shared sessions root that replaces it. */
	readonly to: string;
}

/**
 * The redirection for one agent dir, computed per call: inactive for a plain pi
 * run, whose agent dir's own `sessions` child is the store, and for an agent dir
 * that already is the shared one. The dir is a parameter because one process can
 * serve several profiles (a desktop host opens a tab per profile) while the
 * environment only names the default. `PI_CODING_AGENT_SESSION_DIR` does not
 * switch it off: it moves the target, so a caller that ignores the variable and
 * lands in the profile tree still ends up in the store the user named.
 */
function sessionsRouting(agentDir?: string): SessionsRouting | undefined {
	const from = join(agentDir ?? getAgentDir(), "sessions");
	const to = getSessionsRootDir(agentDir);
	return pathsEqual(from, to) ? undefined : { from, to };
}

/**
 * Map a session directory onto the shared store, keeping its position inside the
 * profile's sessions tree so a `--<cwd>--` partition stays a partition and a flat
 * directory stays flat. Directories outside that tree are the user's own choice
 * (`--session-dir`, a setting) and pass through untouched.
 */
function toSharedSessionDir(dir: string, routing: SessionsRouting): string {
	const resolved = resolvePath(dir);
	if (!isPathWithin(routing.from, resolved)) return resolved;
	const relativePath = relative(routing.from, resolved);
	return relativePath ? join(routing.to, relativePath) : routing.to;
}

/**
 * The redirection a named session directory falls under, read from the path
 * itself. Callers that pass a directory ({plus-api} hands `getDefaultSessionDir`'s
 * answer to `create`; a host resumes from a path it remembered) do not also name
 * their agent dir, and one process can serve several profiles, so the tab's own
 * directory decides, never the environment's default. A directory inside no
 * profile's sessions tree is the user's own choice: it answers the process rule,
 * whose redirection leaves it untouched.
 */
function routingForSessionDir(sessionDir: string): SessionsRouting | undefined {
	const resolved = resolvePath(sessionDir);
	for (let dir = resolved; ; dir = dirname(dir)) {
		if (hubProfileNameFor(dir)) {
			const from = join(dir, "sessions");
			if (!isPathWithin(from, resolved)) return sessionsRouting();
			const to = getSessionsRootDir(dir);
			return pathsEqual(from, to) ? undefined : { from, to };
		}
		if (dirname(dir) === dir) return sessionsRouting();
	}
}

/**
 * The partition directory name for a cwd, as upstream encodes it: the absolute
 * path without its leading separator, `/`, `\` and `:` folded to `-`.
 */
function partitionName(cwd: string): string {
	return `--${resolvePath(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
}

/**
 * The shared store's partition for a cwd. Upstream's `getDefaultSessionDir`
 * computes this name but also creates the directory, and a session that never
 * reaches a user or assistant message must not leave an empty one behind
 * (upstream defers creation to the first write, which mkdirs recursively).
 */
function sharedSessionDirFor(cwd: string, routing: SessionsRouting): string {
	return join(routing.to, partitionName(cwd));
}

/**
 * Route a call's session-directory argument: the shared partition when the caller
 * used a default, a mapped directory when it passed one. The argument itself
 * decides the redirection, so a caller that is not this process's profile is
 * routed by its own directory.
 */
function routeSessionDir(cwd: string, sessionDir: string | undefined): string | undefined {
	if (sessionDir === undefined) {
		const routing = sessionsRouting();
		return routing ? sharedSessionDirFor(cwd, routing) : undefined;
	}
	const routing = routingForSessionDir(sessionDir);
	return routing ? toSharedSessionDir(sessionDir, routing) : sessionDir;
}

/**
 * Take a transcript path that still names a profile-side tree (a tab restored from
 * a build that linked `sessions`, a path remembered before the move) from the
 * shared store, where the transcript lives now. When neither copy exists the mapped
 * path stands, so the failure names where sessions belong.
 */
function healSessionPath(sessionPath: string): string {
	const routing = routingForSessionDir(sessionPath);
	if (!routing) return sessionPath;
	const mapped = toSharedSessionDir(sessionPath, routing);
	if (pathsEqual(mapped, resolvePath(sessionPath))) return sessionPath;
	return existsSync(mapped) || !existsSync(sessionPath) ? mapped : sessionPath;
}

/**
 * Upstream's default-partition lookup, on the shared store (the shadowed name
 * above; the star export defers to this declaration). Hosts and extensions call
 * this one - plus-api builds its session factory from it, `/cd` relocates
 * through it - while upstream's own module-scope calls are covered by the
 * patched statics below. The profile-side path is computed rather than asked of
 * upstream because upstream creates the directory it returns, which is exactly
 * the `<profile>/sessions` leaf this routing drops. Outside a hub profile the
 * redirection is inactive and upstream answers, so a plain run is unchanged.
 */
export function getDefaultSessionDir(cwd: string, agentDir?: string): string {
	const routing = sessionsRouting(agentDir);
	if (!routing) return upstreamGetDefaultSessionDir(cwd, agentDir);
	const dir = toSharedSessionDir(join(agentDir ?? getAgentDir(), "sessions", partitionName(cwd)), routing);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Move a constructed manager onto the shared store. Upstream derives both the
 * directory and the transcript path from the profile's agent dir (the
 * constructor joins them, `open()` keeps the path it was handed), so both move.
 * Without the file the first write would mkdir `<profile>/sessions/...` again -
 * the path this routing exists to drop. A directory that is only the routed
 * default loses upstream's "custom" mark, which the resume hints would
 * otherwise echo back as `--session-dir`; `assumedDefault` is that directory when
 * the call chose it from the transcript rather than from a routing (an `open()`
 * in a host whose own agent dir already is the store).
 */
function routeManagerSessions(manager: SessionManager, assumedDefault?: string): void {
	const internals = manager as unknown as ManagerInternals;
	const sessionDir = internals.getSessionDir();
	if (!sessionDir) return; // in-memory manager: no store to route
	// The manager's own directory decides: a host that named a profile (or a
	// remembered profile-side path) gets that profile's store, not this process's.
	const routing = routingForSessionDir(sessionDir);
	if (routing) {
		const shared = toSharedSessionDir(sessionDir, routing);
		const sessionFile = internals.getSessionFile();
		if (sessionFile) internals.sessionFile = toSharedSessionDir(sessionFile, routing);
		internals.sessionDir = shared;
		if (pathsEqual(shared, sharedSessionDirFor(internals.getCwd(), routing))) {
			internals.customSessionDir = undefined;
		}
	}
	if (assumedDefault && pathsEqual(sessionDir, assumedDefault)) internals.customSessionDir = undefined;
}

/**
 * The directory `open()` keeps for a transcript whose caller named none: the
 * transcript's own, mapped onto the shared store when it still sits in the
 * profile-side tree. Upstream would derive a partition from the header cwd and
 * create the profile-side leaf; the file already says where it lives, so nothing
 * has to be created or parsed.
 */
function openSessionDir(sessionPath: string): string {
	const dir = dirname(sessionPath);
	const routing = routingForSessionDir(dir);
	return routing ? toSharedSessionDir(dir, routing) : dir;
}

const statics = SessionManager as unknown as {
	create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager;
	open(sessionPath: string, sessionDir?: string, cwdOverride?: string): SessionManager;
	continueRecent(cwd: string, sessionDir?: string): SessionManager;
	findById(cwd: string, sessionId: string, sessionDir?: string): string | undefined;
	forkFrom(sourcePath: string, targetCwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager;
	list(...args: unknown[]): Promise<SessionInfo[]>;
	listAll(...args: unknown[]): Promise<SessionInfo[]>;
};

const self = statics as unknown as typeof SessionManager;

const upstreamCreate = statics.create;
statics.create = (cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager => {
	const manager = upstreamCreate.call(self, cwd, routeSessionDir(cwd, sessionDir), options);
	routeManagerSessions(manager);
	return manager;
};

const upstreamOpen = statics.open;
statics.open = (sessionPath: string, sessionDir?: string, cwdOverride?: string): SessionManager => {
	const healed = healSessionPath(sessionPath);
	const named = sessionDir !== undefined;
	const dir = named ? routeSessionDir(cwdOverride ?? process.cwd(), sessionDir) : openSessionDir(healed);
	const manager = upstreamOpen.call(self, healed, dir, cwdOverride);
	routeManagerSessions(manager, named ? undefined : dir);
	return manager;
};

const upstreamContinueRecent = statics.continueRecent;
statics.continueRecent = (cwd: string, sessionDir?: string): SessionManager => {
	// Discovery has to look in the shared store, and upstream would create the
	// profile-side partition while doing it: pass the routed directory instead.
	const manager = upstreamContinueRecent.call(self, cwd, routeSessionDir(cwd, sessionDir));
	routeManagerSessions(manager);
	return manager;
};

const upstreamFindById = statics.findById;
statics.findById = (cwd: string, sessionId: string, sessionDir?: string): string | undefined =>
	upstreamFindById.call(self, cwd, sessionId, routeSessionDir(cwd, sessionDir));

const upstreamForkFrom = statics.forkFrom;
statics.forkFrom = (
	sourcePath: string,
	targetCwd: string,
	sessionDir?: string,
	options?: NewSessionOptions,
): SessionManager => {
	const manager = upstreamForkFrom.call(
		self,
		healSessionPath(sourcePath),
		targetCwd,
		routeSessionDir(targetCwd, sessionDir),
		options,
	);
	// The fork inherits the source transcript's history, not its host: stamp with
	// the caller's override or this process's mode. The routing bookkeeping is the
	// same the other factories do: the explicit directory was ours.
	routeManagerSessions(manager);
	stampHeader(manager as unknown as ManagerInternals, options);
	return manager;
};

/** Headers are one line; a bounded prefix read is enough to spot the marker. */
const HEADER_PREFIX_BYTES = 64 * 1024;

/**
 * Path -> marker. The marker is written once, as the first line of an append-only
 * transcript, so a resolved path never changes and the picker can re-filter the
 * same files on every partial-progress tick without re-reading them.
 */
const interactiveFlagByPath = new Map<string, boolean | undefined>();

async function readInteractiveFlag(filePath: string): Promise<boolean | undefined> {
	if (interactiveFlagByPath.has(filePath)) return interactiveFlagByPath.get(filePath);
	const flag = await probeInteractiveFlag(filePath);
	interactiveFlagByPath.set(filePath, flag);
	return flag;
}

/** Read the header once. Unreadable, empty, or oversized transcripts count as unmarked. */
async function probeInteractiveFlag(filePath: string): Promise<boolean | undefined> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, "r");
		const buffer = Buffer.alloc(HEADER_PREFIX_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, HEADER_PREFIX_BYTES, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		const newline = text.indexOf("\n");
		const firstLine = newline === -1 ? text : text.slice(0, newline);
		const parsed: unknown = JSON.parse(firstLine);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const header = parsed as Partial<SessionHeader> & { type?: unknown };
		return header.type === "session" && typeof header.interactive === "boolean" ? header.interactive : undefined;
	} catch {
		// Unreadable, empty, or an oversized header: treat as unmarked (= visible).
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function decorateInteractive(infos: SessionInfo[]): Promise<SessionInfo[]> {
	await Promise.all(
		infos.map(async (info) => {
			const interactive = await readInteractiveFlag(info.path);
			if (interactive !== undefined) info.interactive = interactive;
		}),
	);
	return infos;
}

/**
 * Read side of the transcript text: the resume picker and SDK hosts show
 * `firstMessage` raw, so the expanded skill-invocation blocks of skill-first
 * prompts are replaced with the user's own text (or the skill names).
 */
function sanitizeFirstMessage(infos: SessionInfo[]): SessionInfo[] {
	for (const info of infos) info.firstMessage = stripLeadingSkillBlocks(info.firstMessage);
	return infos;
}

/**
 * Drop transcripts explicitly marked headless, keep everything else. For
 * user-facing session lists only (`--resume` / `/resume`): unmarked sessions stay
 * visible. Entries already decorated by the patched `list` / `listAll` filter
 * without touching the disk; raw partial-progress entries fall back to the
 * memoized header read.
 */
export async function filterInteractiveSessions(sessions: readonly SessionInfo[]): Promise<SessionInfo[]> {
	const flags = await Promise.all(
		sessions.map(async (session) => session.interactive ?? (await readInteractiveFlag(session.path))),
	);
	const kept: SessionInfo[] = [];
	for (let index = 0; index < sessions.length; index++) {
		const session = sessions[index];
		if (session && flags[index] !== false) kept.push(session);
	}
	return kept;
}

const upstreamList = statics.list;
statics.list = (...args: unknown[]): Promise<SessionInfo[]> => {
	// list(cwd, sessionDir?, onProgress?, signal?): the cwd is always given.
	const cwd = typeof args[0] === "string" ? args[0] : process.cwd();
	const sessionDir = typeof args[1] === "string" ? args[1] : undefined;
	args[1] = routeSessionDir(cwd, sessionDir);
	return upstreamList
		.apply(statics as never, args)
		.then(sanitizeFirstMessage)
		.then(decorateInteractive);
};

const upstreamListAll = statics.listAll;
statics.listAll = (...args: unknown[]): Promise<SessionInfo[]> => {
	// listAll() takes (sessionDir?, onProgress?, signal?) in any shape. With no
	// directory upstream falls back to its own getSessionsDir(), which ./config.ts
	// already redirects to the shared store.
	const sessionDir = args[0];
	if (typeof sessionDir === "string") args[0] = routeSessionDir(process.cwd(), sessionDir);
	return upstreamListAll
		.apply(statics as never, args)
		.then(sanitizeFirstMessage)
		.then(decorateInteractive);
};

/**
 * Delete a persisted session transcript file. Returns true when the file was
 * removed, false when it did not exist. Throws for paths that do not look
 * like session files (guards against deleting arbitrary files). Does not
 * affect sessions already opened in a SessionManager instance.
 */
SessionManager.deleteSession = (filePath: string): boolean => {
	// A remembered path still naming the profile-side tree deletes the transcript
	// the store actually holds.
	const resolved = resolvePath(healSessionPath(filePath));
	if (!resolved.endsWith(".jsonl")) {
		throw new Error(`Refusing to delete non-session file: ${resolved}`);
	}
	if (!existsSync(resolved)) return false;
	if (!statSync(resolved).isFile()) {
		throw new Error(`Session path is not a file: ${resolved}`);
	}
	rmSync(resolved);
	return true;
};

/**
 * Case-insensitive substring search over session history: matches the session
 * name, the first user message, or any user/assistant message text
 * (`SessionInfo.allMessagesText`). Returns full `SessionInfo` entries ordered
 * by last activity, newest first — same shape as `listAll()`, and decorated
 * with the interactive marker because it delegates to the patched `listAll`.
 * An empty or whitespace-only query returns `[]`.
 * @param query Search text (trimmed)
 * @param sessionDir Optional session directory to scope the search to; defaults to all project dirs.
 * @param onProgress Optional callback for progress updates (loaded, total)
 * @param signal Optional abort signal
 */
SessionManager.search = async (
	query: string,
	sessionDir?: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> => {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const sessions = sessionDir
		? await SessionManager.listAll(sessionDir, onProgress, signal)
		: await SessionManager.listAll(onProgress, signal);
	return sessions.filter(
		(session) =>
			(session.name?.toLowerCase().includes(needle) ?? false) ||
			session.firstMessage.toLowerCase().includes(needle) ||
			session.allMessagesText.toLowerCase().includes(needle),
	);
};
