/**
 * Session sharing for SDK hosts: the programmatic form of `/export` and
 * `roam import`.
 *
 * A host dumps a session with `writeSessionMarkdown(manager, path?)` — the same
 * call the CLI makes through `AgentSession.exportToMarkdown`, which the upstream
 * SDK `AgentSession` type does not declare — hands the markdown to another host
 * however it likes, and restores it with `importSessionMarkdown(path)`.
 *
 * The restore needs no running session: it reads the dump and writes the store,
 * like `roam import` does before pi starts. It writes under the dump's original
 * session id — deleting a stored session with that id first — so the host can then
 * open that session and get the very session that was shared, including its parent
 * chain, model changes and recaps: `createPlusAgentSessionRuntime({ cwd:
 * imported.cwd, sessionManager: SessionManager.open(imported.path) })`, or
 * `AgentSessionRuntime.switchSession(imported.path)` from an existing runtime.
 *
 * Because it rewrites that stored file, importing belongs before a session runs:
 * the CLI does it as `roam import` and the TUI deliberately has no `/import`. A
 * host that imports while its own session is running passes `openSessionId`, which
 * turns overwriting that session's file into an error.
 *
 * `renderSessionMarkdown` and `parseSessionShareMarkdown` are exported for hosts
 * that move dumps as strings (a clipboard, an HTTP body, a chat message) instead
 * of files; `SessionShareError` names parse failures with the line that failed.
 * The markdown stays readable on its own: header table, recap, transcript with
 * tool output, and a `roam-session-jsonl` block that carries the session record
 * the import reads.
 */

export {
	defaultSessionMarkdownPath,
	type ImportedSession,
	type ImportSessionOptions,
	importSessionMarkdown,
	parseSessionShareMarkdown,
	renderSessionMarkdown,
	SessionShareError,
	type SessionSharePayload,
	serializeSessionShare,
	writeSessionMarkdown,
} from "../../plus/src/coding-agent/core/session-share.ts";
