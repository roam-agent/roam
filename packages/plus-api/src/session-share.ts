/**
 * Session sharing for SDK hosts: the programmatic form of `/export` and
 * `roam import`.
 *
 * A host dumps a session with `writeSessionArchive(manager, path?)` — the same call
 * the CLI makes through `AgentSession.exportToRoam`, which the upstream SDK
 * `AgentSession` type does not declare — hands the `.roam` file to another host
 * however it likes, and restores it with `importSessionArchive(path)`.
 *
 * The file is a ZIP archive of two entries: `session.md`, a readable summary
 * (header table, recap, transcript with tool output) and `session.jsonl`, the
 * session record the import reads verbatim. `renderSessionSummary` and
 * `serializeSessionShare` produce those pieces separately for hosts that move them
 * as strings, and `serializeSessionArchive`/`parseSessionArchive` move whole
 * archives as bytes (an HTTP body, a database blob) instead of files.
 *
 * The restore needs no running session and no model: it reads the archive and
 * writes the store, like `roam import` does before pi starts. It writes under the
 * archive's original session id — deleting a stored session with that id first — so
 * the host can then open that session and get the very session that was shared,
 * including its parent chain, model changes and recaps: `createPlusAgentSessionRuntime({ cwd:
 * imported.cwd, sessionManager: SessionManager.open(imported.path) })`, or
 * `AgentSessionRuntime.switchSession(imported.path)` from an existing runtime.
 *
 * Because it rewrites that stored file, importing belongs before a session runs:
 * the CLI does it as `roam import` and the TUI deliberately has no `/import`. A
 * host that imports while its own session is running passes `openSessionId`, which
 * turns overwriting that session's file into an error. `SessionShareError` carries
 * failures (an unreadable archive, a record line that fails to parse) with the line
 * that failed.
 */

export {
	defaultSessionArchivePath,
	type ImportedSession,
	type ImportSessionOptions,
	importSessionArchive,
	parseSessionArchive,
	renderSessionSummary,
	SessionShareError,
	type SessionSharePayload,
	serializeSessionArchive,
	serializeSessionShare,
	writeSessionArchive,
	writeSessionSummary,
} from "../../plus/src/coding-agent/core/session-share.ts";
