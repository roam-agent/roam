/**
 * `roam import <path.roam>`: the argument split that turns a shared archive into a
 * pi invocation, without launching pi.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../plus/src/coding-agent/core/session-manager.ts";
import { writeSessionArchive } from "../../../plus/src/coding-agent/core/session-share.ts";
import { IMPORT_USAGE, parseImportCommand, runImportCommand } from "../../src/coding-agent/cli/session-import.ts";

const root = mkdtempSync(join(tmpdir(), "roam-import-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
});

afterAll(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function writeDump(name: string): { path: string; id: string; cwd: string } {
	const cwd = join(root, "work");
	const manager = SessionManager.create(cwd, join(root, "source-sessions"));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "carry this over" }], timestamp: 1 });
	return { path: writeSessionArchive(manager, join(root, name)), id: manager.getSessionId(), cwd };
}

describe("roam import", () => {
	it("ignores every other invocation", () => {
		expect(parseImportCommand([])).toBeUndefined();
		expect(parseImportCommand(["--print", "import"])).toBeUndefined();
	});

	it("splits the dump from the flags meant for pi", () => {
		expect(parseImportCommand(["import", "shared.roam", "-p", "continue"])).toEqual({
			source: "shared.roam",
			rest: ["-p", "continue"],
		});
	});

	it("asks for a path instead of taking the next flag", () => {
		expect(() => parseImportCommand(["import"])).toThrow(IMPORT_USAGE);
		expect(() => parseImportCommand(["import", "--print"])).toThrow(IMPORT_USAGE);
	});

	it("imports the dump and points pi at it", () => {
		const dump = writeDump("shared.roam");
		const command = parseImportCommand(["import", dump.path, "-p", "continue"]);
		if (!command) throw new Error("expected an import command");

		const args = runImportCommand(command);

		expect(args[0]).toBe("--session");
		expect(args.slice(2)).toEqual(["-p", "continue"]);
		const stored = SessionManager.open(args[1] as string);
		expect(stored.getSessionId()).toBe(dump.id);
		expect(JSON.stringify(stored.getBranch())).toContain("carry this over");
	});

	it("refuses to combine an import with another session selection", () => {
		const dump = writeDump("again.roam");
		const command = parseImportCommand(["import", dump.path, "--resume"]);
		if (!command) throw new Error("expected an import command");

		expect(() => runImportCommand(command)).toThrow("--resume");
	});
});
