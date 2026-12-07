/**
 * Sessions shared through the SDK: export a `.roam` archive, import it with no
 * session running and no model configured, then start a runtime on it. Runs against
 * temp cwds and agent dirs so it never touches ~/.pi.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	createPlusAgentSessionRuntime,
	importSessionArchive,
	SessionManager,
	writeSessionArchive,
} from "../src/api.ts";

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "roam-share-"));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("session sharing through the SDK", () => {
	it("imports an archive before any session exists and starts on it", async () => {
		const cwd = makeTempDir();
		const sharePath = join(makeTempDir(), "share.roam");
		const sender = await createPlusAgentSessionRuntime({ cwd, agentDir: makeTempDir() });
		const sharedId = sender.session.sessionManager.getSessionId();
		try {
			sender.session.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "carry this over" }],
				timestamp: Date.now(),
			});
			expect(writeSessionArchive(sender.session.sessionManager, sharePath)).toBe(sharePath);
		} finally {
			await sender.dispose();
		}

		// A host's own store: import without a session resolves it from the agent dir.
		process.env.PI_CODING_AGENT_DIR = makeTempDir();
		const imported = importSessionArchive(sharePath);
		expect(imported.id).toBe(sharedId);
		expect(imported.replaced).toBe(false);
		expect(existsSync(imported.path)).toBe(true);

		const restored = await createPlusAgentSessionRuntime({
			cwd: imported.cwd,
			agentDir: makeTempDir(),
			sessionManager: SessionManager.open(imported.path),
		});
		try {
			const manager = restored.session.sessionManager;
			expect(manager.getSessionId()).toBe(sharedId);
			expect(JSON.stringify(manager.getBranch())).toContain("carry this over");
		} finally {
			await restored.dispose();
		}
	});
});
