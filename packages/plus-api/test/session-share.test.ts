/**
 * Sessions shared through the SDK: render a session to markdown, import the dump
 * into another install's store under the same id, and switch the runtime onto it.
 * Runs against temp cwds/agent dirs so it never touches ~/.pi.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../coding-agent/src/core/session-manager.ts";
import { createPlusAgentSessionRuntime, importSessionMarkdown, writeSessionMarkdown } from "../src/api.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "roam-share-"));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("session sharing through the SDK", () => {
	it("imports an exported session under its own id and switches to it", async () => {
		const cwd = makeTempDir();
		const sender = await createPlusAgentSessionRuntime({ cwd, agentDir: makeTempDir() });
		const sharePath = join(makeTempDir(), "share.md");
		const importedId: string = sender.session.sessionManager.getSessionId();
		try {
			sender.session.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "carry this over" }],
				timestamp: Date.now(),
			});
			expect(writeSessionMarkdown(sender.session.sessionManager, sharePath)).toBe(sharePath);
		} finally {
			await sender.dispose();
		}

		const receiverAgentDir = makeTempDir();
		const receiver = await createPlusAgentSessionRuntime({ cwd, agentDir: receiverAgentDir });
		try {
			expect(receiver.session.sessionManager.getSessionId()).not.toBe(importedId);
			const imported = importSessionMarkdown(sharePath, {
				sessionDir: getDefaultSessionDir(cwd, receiverAgentDir),
			});
			expect(imported.id).toBe(importedId);
			expect(imported.replaced).toBe(false);
			expect(await receiver.switchSession(imported.path)).toEqual({ cancelled: false });

			const restored = receiver.session.sessionManager;
			expect(restored.getSessionId()).toBe(importedId);
			const prompts = restored.getBranch().filter((entry) => entry.type === "message");
			expect(JSON.stringify(prompts)).toContain("carry this over");
			expect(existsSync(imported.path)).toBe(true);
		} finally {
			await receiver.dispose();
		}
	});
});
