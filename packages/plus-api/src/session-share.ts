/**
 * Session sharing for SDK hosts: the programmatic form of `/export` and `/import`.
 *
 * A host dumps a session with `writeSessionMarkdown(manager, path?)` — the same
 * call the CLI makes through `AgentSession.exportToMarkdown`, which the upstream
 * SDK `AgentSession` type does not declare — hands
 * the markdown to another host however it likes, and restores it with
 * `importSessionMarkdown(path)`. The restore writes the dump into a session store
 * under its original session id — deleting a stored session with that id first —
 * so switching to it afterwards (`AgentSessionRuntime.switchSession(imported.path)`,
 * the SDK's `/resume`) resumes the very session that was shared, including its
 * parent chain, model changes and recaps.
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
