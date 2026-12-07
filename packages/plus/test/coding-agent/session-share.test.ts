/**
 * Tests for session sharing (plus/src/coding-agent/core/session-share.ts): the
 * markdown dump renders a readable session (header table, recap, transcript) over
 * a `roam-session-jsonl` payload, the payload round-trips exactly through parse,
 * an import recreates the session under its own id in the store and replaces a
 * stored session with that id, the default export path is the session's cwd, and
 * a malformed dump fails with the line that broke.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionHeader } from "../../src/coding-agent/core/session-manager.ts";
import { SessionManager } from "../../src/coding-agent/core/session-manager.ts";
import {
	defaultSessionMarkdownPath,
	importSessionMarkdown,
	parseSessionShareMarkdown,
	renderSessionMarkdown,
	SessionShareError,
	serializeSessionShare,
	writeSessionMarkdown,
} from "../../src/coding-agent/core/session-share.ts";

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

	it("renders a readable dump over a payload block", () => {
		const { manager } = session();
		const markdown = renderSessionMarkdown(manager);

		expect(markdown).toContain(`# Session ${manager.getSessionId()}`);
		expect(markdown).toContain(`| Session ID | ${manager.getSessionId()} |`);
		expect(markdown).toContain("| Model | anthropic/claude-sonnet-4 |");
		expect(markdown).toContain("## Recap\n\nFailing npm test in the editor");
		expect(markdown).toContain("fix the failing test");
		expect(markdown).toContain("Called `bash`:");
		expect(markdown).toContain("**The tool reported an error.**");
		expect(markdown).toContain("<summary>thinking</summary>");
		expect(markdown).toContain("cache_warm: 5 input, 0 output, 0 cache read, 7 cache write (12 tokens, $0.0000).");
		expect(markdown).toContain("```roam-session-jsonl");
		// The payload is last, so nothing below it can be mistaken for it.
		expect(markdown.trimEnd().endsWith("```")).toBe(true);
	});

	it("round-trips the session record through parse", () => {
		const { manager } = session();
		const parsed = parseSessionShareMarkdown(renderSessionMarkdown(manager));

		expect(parsed.header.id).toBe(manager.getSessionId());
		expect(parsed.header.cwd).toBe(manager.getCwd());
		expect(parsed.entries.map((entry) => entry.id)).toEqual(manager.getBranch().map((entry) => entry.id));
		expect(parsed.jsonl).toBe(serializeSessionShare(headerOf(manager), manager.getBranch()));
	});

	it("writes the default dump into the session's cwd", () => {
		const { manager, cwd } = session();
		const file = writeSessionMarkdown(manager);

		expect(file).toBe(defaultSessionMarkdownPath(manager));
		expect(file).toBe(path.join(cwd, `session-${manager.getSessionId()}.md`));
		const written = fs.readFileSync(file, "utf8");
		expect(written.startsWith(`# Session ${manager.getSessionId()}`)).toBe(true);
		expect(written).toContain(serializeSessionShare(headerOf(manager), manager.getBranch()));
	});

	it("treats an extensionless export path as a directory", () => {
		const { manager } = session();
		const outDir = tempDir("dumps");
		const file = writeSessionMarkdown(manager, outDir);

		expect(file).toBe(path.join(outDir, `session-${manager.getSessionId()}.md`));
		expect(fs.existsSync(file)).toBe(true);
	});

	it("imports a dump into the default store under its own id", () => {
		const { manager, cwd } = session();
		const dump = writeSessionMarkdown(manager, path.join(tempDir("dumps"), "shared.md"));

		const imported = importSessionMarkdown(dump);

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
		const { manager } = session();
		const dump = writeSessionMarkdown(manager, path.join(tempDir("dumps"), "shared.md"));

		const first = importSessionMarkdown(dump);
		// A newer local copy of the same session, then the shared dump again.
		SessionManager.open(first.path).appendMessage({
			role: "user",
			content: [{ type: "text", text: "a line the dump does not have" }],
			timestamp: Date.now(),
		});
		const second = importSessionMarkdown(dump);

		expect(second.replaced).toBe(true);
		expect(second.path).toBe(first.path);
		expect(fs.readFileSync(second.path, "utf8")).toBe(parseSessionShareMarkdown(fs.readFileSync(dump, "utf8")).jsonl);
		expect(SessionManager.open(second.path).getBranch()).toHaveLength(manager.getBranch().length);
	});

	it("honors an explicit session directory", () => {
		const { manager } = session();
		const dump = writeSessionMarkdown(manager, path.join(tempDir("dumps"), "shared.md"));
		const store = tempDir("own-store");

		const imported = importSessionMarkdown(dump, { sessionDir: store });

		expect(path.dirname(imported.path)).toBe(store);
		expect(fs.existsSync(imported.path)).toBe(true);
	});

	it("refuses to import over the session open in the window", () => {
		const { manager } = session();
		const dump = writeSessionMarkdown(manager, path.join(tempDir("dumps"), "shared.md"));

		expect(() => importSessionMarkdown(dump, { openSessionId: manager.getSessionId() })).toThrow(SessionShareError);
		expect(() => importSessionMarkdown(dump, { openSessionId: manager.getSessionId() })).toThrow(
			/is open in this window/,
		);
	});

	it("fails with the line that broke", () => {
		const missingFence = parseError("# Session\n\nnothing here\n");
		expect(missingFence.message).toContain("No `roam-session-jsonl` block found");

		const unclosed = parseError('```roam-session-jsonl\n{"type":"session"}\n');
		expect(unclosed.message).toContain("is never closed");

		const notAHeader = parseError('```roam-session-jsonl\n{"type":"message","id":"a"}\n```\n');
		expect(notAHeader.message).toContain("Line 2: expected the session header");

		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "share-test-id",
			timestamp: new Date().toISOString(),
			cwd: "/tmp",
		});
		const badEntry = parseError(`\`\`\`roam-session-jsonl\n${header}\n{not json\n\`\`\`\n`);
		expect(badEntry.message).toContain("Line 3:");

		const badId = parseError(
			`\`\`\`roam-session-jsonl\n${JSON.stringify({ type: "session", id: "bad/id", timestamp: new Date().toISOString(), cwd: "/tmp" })}\n\`\`\`\n`,
		);
		expect(badId.message).toContain("is not a usable session id");
	});
});

function headerOf(manager: SessionManager): SessionHeader {
	const header = manager.getHeader();
	if (!header) throw new Error("expected a session header");
	return header;
}

function parseError(markdown: string): Error {
	try {
		parseSessionShareMarkdown(markdown);
	} catch (error) {
		if (error instanceof SessionShareError) return error;
		throw error;
	}
	throw new Error("expected the dump to be rejected");
}
