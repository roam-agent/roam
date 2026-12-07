/**
 * Session sharing: a `.roam` file carries a whole session (id, creation time, recap,
 * prompts and tool logs) as a ZIP archive of two entries, and the import that puts
 * it back into a session store under the same session id.
 *
 * `session.md` is written for a human reader and is lossy by design (tool output is
 * cut at TRANSCRIPT_TEXT_LIMIT); `session.jsonl` is the session record itself, one
 * JSON object per line in the session store's own format. Import reads only the
 * record, so a shared session is restored exactly — same id, same entries, same
 * parent chain. No model is involved either way: exporting reads the store, and
 * importing writes it.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	SystemMessage,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { resolvePath } from "../../../../coding-agent/src/utils/paths.ts";
import type { SessionEntry, SessionHeader, SessionManager } from "./session-manager.ts";
import {
	assertValidSessionId,
	getDefaultSessionDir,
	SessionManager as SessionManagerClass,
} from "./session-manager.ts";
import { createZipArchive, readZipArchive } from "./zip-archive.ts";

/** Bumped when the archive layout changes in a way a reader must notice. */
const SHARE_FORMAT_VERSION = 2;
/** The readable half of a shared session; lossy, and never parsed by import. */
const SUMMARY_ENTRY = "session.md";
/** The session record import restores, byte for byte. */
const RECORD_ENTRY = "session.jsonl";
/** Extension of a shared session file. */
const ARCHIVE_EXTENSION = ".roam";
/** Longest tool output kept in the readable transcript; the payload keeps all of it. */
const TRANSCRIPT_TEXT_LIMIT = 4000;
/** Bytes scanned to learn a stored session's id without reading the whole transcript. */
const SESSION_HEADER_PREFIX_BYTES = 64 * 1024;

/** Raised for a dump that cannot be read or parsed, or a session that cannot be stored. */
export class SessionShareError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionShareError";
	}
}

/** A dump parsed back into the session record it was exported from. */
export interface SessionSharePayload {
	header: SessionHeader;
	entries: SessionEntry[];
	/** The payload lines exactly as written, so import restores the record unchanged. */
	jsonl: string;
}

/** A session written into a store by {@link importSessionMarkdown}. */
export interface ImportedSession {
	id: string;
	cwd: string;
	/** Absolute path of the session file that was written. */
	path: string;
	/** True when a stored session with the same id was deleted to make room. */
	replaced: boolean;
}

export interface ImportSessionOptions {
	/** Store directory to write into; defaults to the session's own cwd partition. */
	sessionDir?: string;
	/**
	 * Id of a session that is running in the calling host. An import replaces the
	 * stored file with the dump's id — including the running session's own file if
	 * the ids match — so passing the running id turns that into an error the host
	 * can show. Hosts that import before starting a session pass nothing.
	 */
	openSessionId?: string;
}

/**
 * Renders the readable half of a shared session: summary table, recap and
 * transcript. Lossy; the record entry the import reads is not.
 */
export function renderSessionSummary(manager: SessionManager): string {
	const header = readHeader(manager);
	const entries = manager.getBranch();
	return [
		`# Session ${header.id}`,
		"",
		`The full session record is the \`${RECORD_ENTRY}\` entry of this session's \`.roam\` archive;`,
		"`roam import <file>.roam` restores it. Everything below is for reading.",
		"",
		renderSummaryTable(manager, header, entries),
		"",
		"## Recap",
		"",
		renderRecap(manager),
		"",
		"## Transcript",
		"",
		renderTranscript(entries),
		"",
	].join("\n");
}

/** Default share location: `<session id>.roam` in the session's working directory. */
export function defaultSessionArchivePath(manager: SessionManager): string {
	return join(manager.getCwd(), `${readHeader(manager).id}${ARCHIVE_EXTENSION}`);
}

/**
 * Writes the `.roam` archive and returns the absolute path. A path without an
 * extension is treated as a directory and gets the default file name inside it.
 */
export function writeSessionArchive(manager: SessionManager, outputPath?: string): string {
	const header = readHeader(manager);
	const target = outputPath
		? resolveOutputPath(outputPath, `${header.id}${ARCHIVE_EXTENSION}`)
		: defaultSessionArchivePath(manager);
	writeArchiveFile(target, serializeSessionArchive(manager));
	return target;
}

/** Writes just the readable summary as markdown, and returns the absolute path. */
export function writeSessionSummary(manager: SessionManager, outputPath: string): string {
	const target = resolvePath(outputPath);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, renderSessionSummary(manager), "utf8");
	return target;
}

/**
 * Builds the archive: the readable summary and the session record, stamped with the
 * session's own timestamp so the same session exports to the same bytes.
 */
export function serializeSessionArchive(manager: SessionManager): Uint8Array {
	const header = readHeader(manager);
	const entries = manager.getBranch();
	const encode = (text: string) => new TextEncoder().encode(text);
	return createZipArchive(
		[
			{ name: SUMMARY_ENTRY, data: encode(renderSessionSummary(manager)) },
			{ name: RECORD_ENTRY, data: encode(serializeSessionShare(header, entries)) },
		],
		new Date(header.timestamp),
	);
}

/**
 * Serializes the session record: the header verbatim (its own timestamp, cwd and
 * host flags) followed by the branch entries with the parent chain rebuilt, one
 * JSON object per line. Rebuilding keeps a dump self-contained even when the
 * manager's current leaf is a branch point.
 */
export function serializeSessionShare(header: SessionHeader, entries: SessionEntry[]): string {
	const lines = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (const entry of entries) {
		lines.push(JSON.stringify({ ...entry, parentId }));
		parentId = entry.id;
	}
	return `${lines.join("\n")}\n`;
}

/**
 * Parses a `.roam` archive. Only the session record entry is read, and it is a
 * trust boundary (archives travel between machines): the archive checksums are
 * verified on read, and the header and every record line is checked before use,
 * with errors naming the line that failed.
 */
export function parseSessionArchive(bytes: Uint8Array): SessionSharePayload {
	let entries: Map<string, Uint8Array>;
	try {
		entries = readZipArchive(bytes);
	} catch (error) {
		throw new SessionShareError(`Cannot read the session archive: ${(error as Error).message}`);
	}
	const record = entries.get(RECORD_ENTRY);
	if (!record) {
		throw new SessionShareError(`The archive has no ${RECORD_ENTRY} entry: this is not a roam session file.`);
	}
	return parseSessionRecord(new TextDecoder().decode(record));
}

/**
 * Reads a `.roam` archive and stores its session under its original id, deleting a
 * stored session with that id first. Returns where the session landed. Needs no
 * running session and no model: it only reads the archive and writes the store, so
 * a CLI or an SDK host imports before it opens anything.
 */
export function importSessionArchive(inputPath: string, options: ImportSessionOptions = {}): ImportedSession {
	const { header, jsonl } = parseSessionArchive(readArchiveFile(inputPath));
	if (options.openSessionId === header.id) {
		throw new SessionShareError(
			`Session ${header.id} is running in this host; import replaces that stored file. Import before opening a session, or pass another store.`,
		);
	}
	const sessionDir = options.sessionDir ? resolvePath(options.sessionDir) : getDefaultSessionDir(header.cwd);
	const destination = join(sessionDir, `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
	const existing = findStoredSessions(sessionDir, header.id);
	for (const file of existing) {
		SessionManagerClass.deleteSession(file);
	}
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(destination, jsonl, "utf8");
	return { id: header.id, cwd: header.cwd, path: destination, replaced: existing.length > 0 };
}

/** Parses the record entry: header first, then one entry per line. */
function parseSessionRecord(text: string): SessionSharePayload {
	const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length === 0) {
		throw new SessionShareError(`The ${RECORD_ENTRY} entry is empty.`);
	}
	const header = readSessionHeader(lines[0], 1);
	const entries = lines.slice(1).map((line, offset) => readSessionEntry(line, offset + 2));
	return { header, entries, jsonl: `${lines.join("\n")}\n` };
}

/** Where a relative export path points, with `fallbackName` appended when it names a directory. */
function resolveOutputPath(outputPath: string, fallbackName: string): string {
	const resolved = resolvePath(outputPath);
	return extname(resolved) === "" ? join(resolved, fallbackName) : resolved;
}

function writeArchiveFile(target: string, bytes: Uint8Array): void {
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
}

function readArchiveFile(inputPath: string): Uint8Array {
	try {
		return readFileSync(inputPath);
	} catch (error) {
		throw new SessionShareError(`Cannot read ${inputPath}: ${(error as NodeJS.ErrnoException).message}`);
	}
}

function readHeader(manager: SessionManager): SessionHeader {
	const header = manager.getHeader();
	if (!header) {
		throw new SessionShareError("This session has no header yet, so it cannot be shared.");
	}
	return header;
}

/** Parses the payload's header line. Trust boundary: a dump is input from elsewhere. */
function readSessionHeader(line: string, lineNumber: number): SessionHeader {
	const record = readJsonRecord(line, lineNumber);
	if (record.type !== "session") {
		throw new SessionShareError(`Line ${lineNumber}: expected the session header, found "${String(record.type)}".`);
	}
	if (typeof record.id !== "string") {
		throw new SessionShareError(`Line ${lineNumber}: the session header has no id.`);
	}
	try {
		assertValidSessionId(record.id);
	} catch {
		throw new SessionShareError(`Line ${lineNumber}: "${record.id}" is not a usable session id.`);
	}
	if (typeof record.cwd !== "string" || record.cwd.trim() === "") {
		throw new SessionShareError(`Line ${lineNumber}: the session header has no working directory.`);
	}
	if (typeof record.timestamp !== "string" || Number.isNaN(Date.parse(record.timestamp))) {
		throw new SessionShareError(`Line ${lineNumber}: the session header has no readable timestamp.`);
	}
	return record as unknown as SessionHeader;
}

/** Parses one payload entry line. Trust boundary: a dump is input from elsewhere. */
function readSessionEntry(line: string, lineNumber: number): SessionEntry {
	const record = readJsonRecord(line, lineNumber);
	if (typeof record.type !== "string" || typeof record.id !== "string") {
		throw new SessionShareError(`Line ${lineNumber}: expected an entry with a type and an id.`);
	}
	if (record.type === "session") {
		throw new SessionShareError(`Line ${lineNumber}: a dump carries exactly one session.`);
	}
	if (record.parentId !== null && typeof record.parentId !== "string") {
		throw new SessionShareError(`Line ${lineNumber}: entry ${record.id} has a malformed parentId.`);
	}
	if (typeof record.timestamp !== "string" || Number.isNaN(Date.parse(record.timestamp))) {
		throw new SessionShareError(`Line ${lineNumber}: entry ${record.id} has no readable timestamp.`);
	}
	return record as unknown as SessionEntry;
}

function readJsonRecord(line: string, lineNumber: number): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		throw new SessionShareError(`Line ${lineNumber}: ${(error as Error).message}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new SessionShareError(`Line ${lineNumber}: expected a JSON object.`);
	}
	return parsed as Record<string, unknown>;
}

/**
 * Session files in `sessionDir` whose header carries `id`. Read from the file
 * rather than matched by name: a session can be stored under any name (an import
 * another tool made, a manager opened by an explicit path).
 */
function findStoredSessions(sessionDir: string, id: string): string[] {
	if (!existsSync(sessionDir)) return [];
	const found: string[] = [];
	for (const name of readdirSync(sessionDir)) {
		if (!name.endsWith(".jsonl")) continue;
		const file = join(sessionDir, name);
		if (readStoredSessionId(file) === id) found.push(file);
	}
	return found;
}

/** The id in a session file's first line, or undefined when it is unreadable. */
function readStoredSessionId(filePath: string): string | undefined {
	let fd: number | undefined;
	try {
		if (statSync(filePath).size === 0) return undefined;
		fd = openSync(filePath, "r");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_PREFIX_BYTES);
		const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
		const prefix = buffer.subarray(0, bytesRead).toString("utf8");
		const newline = prefix.indexOf("\n");
		const firstLine = newline === -1 ? prefix : prefix.slice(0, newline);
		const header = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
		return header.type === "session" && typeof header.id === "string" ? header.id : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function renderSummaryTable(manager: SessionManager, header: SessionHeader, entries: SessionEntry[]): string {
	const model = lastEntryOfType(entries, "model_change");
	const thinking = lastEntryOfType(entries, "thinking_level_change");
	const rows: [string, string][] = [
		["Session ID", header.id],
		["Created", header.timestamp],
		["Working directory", header.cwd],
		["Entries", String(entries.length)],
		["Model", model ? `${model.provider}/${model.modelId}` : "(not recorded)"],
		["Thinking level", thinking ? thinking.thinkingLevel : "(not recorded)"],
		// No export timestamp: the archive is stamped with the session's own time, so
		// exporting the same session twice produces the same bytes.
		["Format", `roam-session-share v${SHARE_FORMAT_VERSION}`],
	];
	const name = manager.getSessionName();
	if (name) rows.splice(1, 0, ["Name", name]);
	return [
		"| Field | Value |",
		"| --- | --- |",
		...rows.map(([field, value]) => `| ${field} | ${escapeTableCell(value)} |`),
	].join("\n");
}

/** The recap is the session title the recap extension applied, so the name is the recap. */
function renderRecap(manager: SessionManager): string {
	const name = manager.getSessionName();
	return name ? name : "_(no recap yet)_";
}

function renderTranscript(entries: SessionEntry[]): string {
	if (entries.length === 0) return "_(no entries)_";
	return entries.map((entry, index) => renderEntry(entry, index + 1)).join("\n\n");
}

function renderEntry(entry: SessionEntry, position: number): string {
	const heading = `### ${position}. ${entryLabel(entry)} · ${entry.timestamp}`;
	switch (entry.type) {
		case "message":
			return [heading, "", renderMessage(entry.message)].join("\n");
		case "thinking_level_change":
			return `${heading}\n\nThinking level is now \`${entry.thinkingLevel}\`.`;
		case "model_change":
			return `${heading}\n\nModel is now \`${entry.provider}/${entry.modelId}\`.`;
		case "usage":
			return `${heading}\n\n${renderUsage(entry.kind, entry.usage)}`;
		case "compaction":
			return [heading, "", `Summarized ${entry.tokensBefore} tokens of context.`, "", quoteText(entry.summary)].join(
				"\n",
			);
		case "branch_summary":
			return [heading, "", quoteText(entry.summary)].join("\n");
		case "custom":
			return [heading, "", renderJson(entry.data)].join("\n");
		case "custom_message":
			return [heading, "", renderContent(entry.content)].join("\n");
		case "label":
			return `${heading}\n\nLabel \`${entry.label ?? "(cleared)"}\` on entry \`${entry.targetId}\`.`;
		case "session_info":
			return `${heading}\n\nSession name is \`${entry.name ?? "(cleared)"}\`.`;
		case "context_edit":
			return `${heading}\n\n${
				entry.replacement === null
					? `Entry \`${entry.targetId}\` is left out of the model context.`
					: `The content of entry \`${entry.targetId}\` is replaced in the model context.`
			}`;
	}
}

function entryLabel(entry: SessionEntry): string {
	switch (entry.type) {
		case "message":
			return messageLabel(entry.message);
		case "thinking_level_change":
			return "thinking level change";
		case "model_change":
			return "model change";
		case "usage":
			return `usage · ${entry.kind}`;
		case "compaction":
			return "compaction";
		case "branch_summary":
			return "branch summary";
		case "custom":
			return `custom · ${entry.customType}`;
		case "custom_message":
			return `custom message · ${entry.customType}`;
		case "label":
			return "label";
		case "session_info":
			return "session name";
		case "context_edit":
			return "context edit";
	}
}

function messageLabel(message: AgentMessage): string {
	switch (message.role) {
		case "system":
			return "system";
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "toolResult":
			return `tool result · ${message.toolName}`;
		case "bashExecution":
			return "bash";
		case "custom":
			return `custom message · ${message.customType}`;
		case "branchSummary":
			return "branch summary";
		case "compactionSummary":
			return "compaction summary";
	}
}

function renderMessage(message: AgentMessage): string {
	switch (message.role) {
		case "system":
			return renderContent((message as SystemMessage).content);
		case "user":
			return renderContent((message as UserMessage).content);
		case "assistant":
			return renderAssistant((message as AssistantMessage).content);
		case "toolResult":
			return renderToolResult(message as ToolResultMessage);
		case "bashExecution":
			return renderBash(message);
		case "custom":
			return [
				"<details><summary>custom message</summary>",
				"",
				renderContent(message.content),
				"",
				"</details>",
			].join("\n");
		case "branchSummary":
			return quoteText(message.summary);
		case "compactionSummary":
			return [`Summarized ${message.tokensBefore} tokens of context.`, "", quoteText(message.summary)].join("\n");
	}
}

function renderAssistant(content: AssistantMessage["content"]): string {
	return content
		.map((block) => {
			switch (block.type) {
				case "text":
					return (block as TextContent).text;
				case "thinking":
					return renderDetails("thinking", (block as ThinkingContent).thinking);
				case "toolCall":
					return renderToolCall(block as ToolCall);
			}
			return "";
		})
		.filter((part) => part.trim() !== "")
		.join("\n\n");
}

function renderToolCall(call: ToolCall): string {
	return [`Called \`${call.name}\`:`, "", renderJson(call.arguments)].join("\n");
}

function renderToolResult(message: ToolResultMessage): string {
	const parts: string[] = [];
	if (message.isError) parts.push("**The tool reported an error.**");
	parts.push(renderContent(message.content));
	if (message.details !== undefined) parts.push(renderDetails("details", renderJson(message.details)));
	return parts.join("\n\n");
}

function renderBash(message: Extract<AgentMessage, { role: "bashExecution" }>): string {
	const parts = [`Ran \`${message.command}\``];
	parts.push(message.output.trim() === "" ? "_(no output)_" : codeBlock(truncate(message.output)));
	if (message.exitCode !== undefined && message.exitCode !== 0) parts.push(`Exit code ${message.exitCode}.`);
	if (message.cancelled) parts.push("_Cancelled._");
	if (message.truncated) parts.push("_The output was truncated._");
	if (message.excludeFromContext) parts.push("_Left out of the model context._");
	return parts.join("\n\n");
}

function renderContent(content: UserMessage["content"] | string): string {
	if (typeof content === "string") return truncate(content);
	return content
		.map((block) => {
			if (block.type === "text") return truncate(block.text);
			const bytes = Math.ceil((block.data.length * 3) / 4);
			return `_(image: ${block.mimeType}, about ${bytes} bytes, stored in the session data)_`;
		})
		.filter((part) => part !== "")
		.join("\n\n");
}

function renderUsage(kind: string, usage: Usage): string {
	const counts = `${usage.input} input, ${usage.output} output, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write`;
	return `${kind}: ${counts} (${usage.totalTokens} tokens, $${usage.cost.total.toFixed(4)}).`;
}

/** Details section for content a reader can skip: thinking blocks and tool metadata. */
function renderDetails(summary: string, body: string): string {
	return [`<details><summary>${summary}</summary>`, "", body, "", "</details>"].join("\n");
}

function renderJson(value: unknown): string {
	return codeBlock(JSON.stringify(value, null, 2), "json");
}

/** Blockquote every line so summary prose cannot be mistaken for document structure. */
function quoteText(text: string): string {
	return text
		.split("\n")
		.map((line) => (line.trim() === "" ? ">" : `> ${line}`))
		.join("\n");
}

function truncate(text: string): string {
	if (text.length <= TRANSCRIPT_TEXT_LIMIT) return text;
	const dropped = text.length - TRANSCRIPT_TEXT_LIMIT;
	return `${text.slice(0, TRANSCRIPT_TEXT_LIMIT)}\n\n_… ${dropped} more characters, kept in the session data._`;
}

/** Fence longer than any backtick run inside `text`, so the block cannot be split. */
function codeBlock(text: string, info = ""): string {
	let longestRun = 0;
	for (const run of text.matchAll(/`+/g)) {
		longestRun = Math.max(longestRun, run[0].length);
	}
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return `${fence}${info}\n${text}\n${fence}`;
}

function escapeTableCell(value: string): string {
	return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function lastEntryOfType<T extends SessionEntry["type"]>(
	entries: SessionEntry[],
	type: T,
): Extract<SessionEntry, { type: T }> | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === type) return entry as Extract<SessionEntry, { type: T }>;
	}
	return undefined;
}
