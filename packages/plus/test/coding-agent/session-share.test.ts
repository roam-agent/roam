/**
 * Tests for session sharing (plus/src/coding-agent/core/session-share.ts): the
 * `.roam` archive holds a readable summary and the session record, the record
 * round-trips exactly through parse, an import recreates the session under its own
 * id in the store and replaces a stored session with that id, the default export
 * path is the session's cwd, and a damaged archive fails with what broke.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionHeader } from "../../src/coding-agent/core/session-manager.ts";
import { SessionManager } from "../../src/coding-agent/core/session-manager.ts";
import {
	defaultSessionArchivePath,
	importSessionArchive,
	parseSessionArchive,
	renderSessionSummary,
	serializeSessionArchive,
	serializeSessionShare,
	writeSessionArchive,
	writeSessionSummary,
} from "../../src/coding-agent/core/session-share.ts";
import { createZipArchive, readZipArchive } from "../../src/coding-agent/core/zip-archive.ts";

let root: string;
let previousAgentDir: string | undefined;

function tempDir(name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** A session with the entry kinds a real transcript carries: prompts, tool work, recap. */
function makeSession(cwd: string, sessionDir: string): SessionManager {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendModelChange("anthropic", "claude-sonnet-4");
	manager.appendThinkingLevelChange("medium");
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "fix the failing test" }],
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "look at the test first" },
			{ type: "text", text: "Running the suite." },
			{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } },
		],
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4",
		stopReason: "toolUse",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "1 failed" }],
		isError: true,
		timestamp: Date.now(),
	});
	manager.appendUsage("cache_warm", "anthropic", "claude-sonnet-4", {
		input: 5,
		output: 0,
		cacheRead: 0,
		cacheWrite: 7,
		totalTokens: 12,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	manager.appendCustomEntry("roam-session-recap", { name: "Failing npm test in the editor" });
	manager.appendSessionInfo("Failing npm test in the editor");
	return manager;
}

describe("session sharing", () => {
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-session-share-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		// The import's default store is the agent dir's, so the test owns it.
		process.env.PI_CODING_AGENT_DIR = tempDir("agent");
	});

	afterEach(() => {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		fs.rmSync(root, { recursive: true, force: true });
	});

	function session(): { manager: SessionManager; cwd: string; sessionDir: string } {
		const cwd = tempDir("project");
		const sessionDir = path.join(root, "source-sessions");
		return { manager: makeSession(cwd, sessionDir), cwd, sessionDir };
	}

	function exported(): { manager: SessionManager; cwd: string; file: string } {
		const { manager, cwd } = session();
		const file = writeSessionArchive(manager, path.join(tempDir("shares"), "shared.roam"));
		return { manager, cwd, file };
	}

	it("summarizes the session for a reader", () => {
		const { manager } = session();
		const markdown = renderSessionSummary(manager);

		expect(markdown).toContain(`# Session ${manager.getSessionId()}`);
		expect(markdown).toContain(`| Session ID | ${manager.getSessionId()} |`);
		expect(markdown).toContain("| Model | anthropic/claude-sonnet-4 |");
		expect(markdown).toContain("## Recap\n\nFailing npm test in the editor");
		expect(markdown).toContain("fix the failing test");
		expect(markdown).toContain("Called `bash`:");
		expect(markdown).toContain("**The tool reported an error.**");
		expect(markdown).toContain("<summary>thinking</summary>");
		expect(markdown).toContain("cache_warm: 5 input, 0 output, 0 cache read, 7 cache write (12 tokens, $0.0000).");
		expect(markdown).toContain("`roam import <file>.roam` restores it");
	});

	it("packs the summary and the session record into a zip archive", () => {
		const { manager } = session();
		const archive = serializeSessionArchive(manager);
		const entries = readZipArchive(archive);

		expect([...entries.keys()]).toEqual(["session.md", "session.jsonl"]);
		expect(new TextDecoder().decode(entries.get("session.md"))).toBe(renderSessionSummary(manager));
		expect(new TextDecoder().decode(entries.get("session.jsonl"))).toBe(
			serializeSessionShare(headerOf(manager), manager.getBranch()),
		);
		// Same session, same bytes: an export carries the session timestamp, not the export time.
		expect(serializeSessionArchive(manager)).toEqual(archive);
	});

	it("round-trips the session record through parse", () => {
		const { manager } = session();
		const parsed = parseSessionArchive(serializeSessionArchive(manager));

		expect(parsed.header.id).toBe(manager.getSessionId());
		expect(parsed.header.cwd).toBe(manager.getCwd());
		expect(parsed.entries.map((entry) => entry.id)).toEqual(manager.getBranch().map((entry) => entry.id));
		expect(parsed.jsonl).toBe(serializeSessionShare(headerOf(manager), manager.getBranch()));
	});

	it("writes the default archive into the session's cwd", () => {
		const { manager, cwd } = session();
		const file = writeSessionArchive(manager);

		expect(file).toBe(defaultSessionArchivePath(manager));
		expect(file).toBe(path.join(cwd, `${manager.getSessionId()}.roam`));
		expect(fs.readFileSync(file).subarray(0, 2).toString("latin1")).toBe("PK");
		expect(parseSessionArchive(fs.readFileSync(file)).header.id).toBe(manager.getSessionId());
	});

	it("treats an extensionless export path as a directory", () => {
		const { manager } = session();
		const outDir = tempDir("shares");
		const file = writeSessionArchive(manager, outDir);

		expect(file).toBe(path.join(outDir, `${manager.getSessionId()}.roam`));
		expect(fs.existsSync(file)).toBe(true);
	});

	it("writes the readable half alone when asked for markdown", () => {
		const { manager } = session();
		const file = writeSessionSummary(manager, path.join(tempDir("shares"), "summary.md"));

		expect(fs.readFileSync(file, "utf8")).toBe(renderSessionSummary(manager));
	});

	it("imports an archive into the default store under its own id", () => {
		const { manager, cwd, file } = exported();

		const imported = importSessionArchive(file);

		expect(imported.id).toBe(manager.getSessionId());
		expect(imported.cwd).toBe(cwd);
		expect(imported.replaced).toBe(false);
		expect(fs.existsSync(imported.path)).toBe(true);
		expect(imported.path.startsWith(tempDir("agent"))).toBe(true);
		const restored = SessionManager.open(imported.path);
		expect(restored.getSessionId()).toBe(manager.getSessionId());
		expect(restored.getBranch().map((entry) => entry.id)).toEqual(manager.getBranch().map((entry) => entry.id));
		expect(restored.getSessionName()).toBe("Failing npm test in the editor");
	});

	it("replaces a stored session with the same id", () => {
		const { manager, file } = exported();

		const first = importSessionArchive(file);
		// A newer local copy of the same session, then the shared archive again.
		SessionManager.open(first.path).appendMessage({
			role: "user",
			content: [{ type: "text", text: "a line the archive does not have" }],
			timestamp: Date.now(),
		});
		const second = importSessionArchive(file);

		expect(second.replaced).toBe(true);
		expect(second.path).toBe(first.path);
		expect(fs.readFileSync(second.path, "utf8")).toBe(parseSessionArchive(fs.readFileSync(file)).jsonl);
		expect(SessionManager.open(second.path).getBranch()).toHaveLength(manager.getBranch().length);
	});

	it("refuses to replace the session the host is running", () => {
		const { manager, file } = exported();

		expect(() => importSessionArchive(file, { openSessionId: manager.getSessionId() })).toThrow(
			/is running in this host/,
		);
	});

	it("honors an explicit session directory", () => {
		const { file } = exported();
		const store = tempDir("own-store");

		const imported = importSessionArchive(file, { sessionDir: store });

		expect(path.dirname(imported.path)).toBe(store);
		expect(fs.existsSync(imported.path)).toBe(true);
	});

	it("fails with what broke", () => {
		const notAnArchive = path.join(tempDir("shares"), "not-a-roam-file.roam");
		fs.writeFileSync(notAnArchive, "# Session\n\nnothing here\n");
		expect(() => importSessionArchive(notAnArchive)).toThrow(/not a ZIP archive/);

		const missingRecord = path.join(tempDir("shares"), "summary-only.roam");
		fs.writeFileSync(
			missingRecord,
			createZipArchive([{ name: "session.md", data: new TextEncoder().encode("# Session") }], new Date()),
		);
		expect(() => importSessionArchive(missingRecord)).toThrow(/no session\.jsonl entry/);

		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "share-test-id",
			timestamp: new Date().toISOString(),
			cwd: "/tmp",
		});
		expect(() => parseRecord(`${header}\n{not json`)).toThrow(/Line 2:/);
		expect(() => parseRecord(`${header}\n${JSON.stringify({ type: "message", id: "a" })}`)).toThrow(/Line 2:/);
		expect(() =>
			parseRecord(
				JSON.stringify({ type: "session", id: "bad/id", timestamp: new Date().toISOString(), cwd: "/tmp" }),
			),
		).toThrow(/is not a usable session id/);
	});
});

/** A record-only error check: the archive is a wrapper, the record is what can be malformed. */
function parseRecord(jsonl: string): void {
	parseSessionArchive(
		createZipArchive([{ name: "session.jsonl", data: new TextEncoder().encode(jsonl) }], new Date()),
	);
}

function headerOf(manager: SessionManager): SessionHeader {
	const header = manager.getHeader();
	if (!header) throw new Error("expected a session header");
	return header;
}
