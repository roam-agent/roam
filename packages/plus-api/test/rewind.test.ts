/**
 * Claude Code-style rewind through the SDK: prompt-time snapshots, pre-edit
 * file capture, diff stats, conversation + files restore, and conversation-only
 * restore. Uses the faux provider so no real model is called.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { AgentSession as UpstreamAgentSession } from "../../coding-agent/src/index.ts";
// Vitest does not apply the bundle's module redirect (which substitutes the
// roam AgentSession subclass for upstream's). Copy the overlay's prototype
// methods onto the shared class object once so runtime sessions have them.
import { AgentSession as PlusAgentSession } from "../../plus/src/coding-agent/core/agent-session.ts";
import { createPlusAgentSessionRuntime, ModelRuntime } from "../src/api.ts";

for (const key of ["getRewindTargets", "getRewindDiffStats", "rewind", "getSlashCommands"] as const) {
	const descriptor = Object.getOwnPropertyDescriptor(PlusAgentSession.prototype, key);
	if (descriptor) Object.defineProperty(UpstreamAgentSession.prototype, key, descriptor);
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function createRuntimeWithFiles(files: Record<string, string>) {
	const cwd = mkdtempSync(join(tmpdir(), "roam-rewind-"));
	const agentDir = mkdtempSync(join(tmpdir(), "roam-rewind-agent-"));
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(cwd, name), content);
	}
	const faux = registerFauxProvider({ models: [{ id: "faux-1", reasoning: false }] });
	const queue: Array<ReturnType<typeof fauxAssistantMessage>> = [];
	faux.setResponses(
		Array.from({ length: 32 }, () => (context) => {
			// The recap extension's background title call is a single-message request;
			// answer it so it never consumes a scripted turn response.
			if (context.messages.length === 1) return fauxAssistantMessage("Rewind test");
			return queue.shift() ?? fauxAssistantMessage("unexpected request");
		}),
	);
	const authStorage = AuthStorage.inMemory();
	const model = faux.getModel();
	await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: model.api,
		models: [
			{
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			},
		],
	});
	const runtime = await createPlusAgentSessionRuntime({
		cwd,
		agentDir,
		modelRuntime,
		interactive: false,
	});
	await runtime.session.setModel(modelRuntime.getModel(model.provider, model.id)!);
	// A human-set session name keeps the recap extension from spending a faux
	// response on its background title call.
	runtime.session.sessionManager.appendSessionInfo("rewind test");
	const previousBase = process.env.ROAM_BASE_AGENT_DIR;
	process.env.ROAM_BASE_AGENT_DIR = agentDir;
	cleanups.push(async () => {
		if (previousBase === undefined) delete process.env.ROAM_BASE_AGENT_DIR;
		else process.env.ROAM_BASE_AGENT_DIR = previousBase;
		await runtime.dispose();
		faux.unregister();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});
	return { runtime, faux, cwd, agentDir, queue };
}

describe("SDK rewind and file checkpoints", () => {
	it("captures prompt snapshots and restores files with the conversation", async () => {
		const { runtime, cwd, queue } = await createRuntimeWithFiles({ "a.txt": "original\n" });
		const session = runtime.session as PlusAgentSession;
		assert(typeof session.rewind === "function", "session.rewind exposed");

		queue.push(
			fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content: "changed once\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("first done"),
			fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content: "changed twice\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("second done"),
		);

		await session.prompt("first request");
		await session.waitForIdle();
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("changed once\n");
		await session.prompt("second request");
		await session.waitForIdle();
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("changed twice\n");

		const targets = session.getRewindTargets();
		expect(targets.map((target) => target.text)).toEqual(["first request", "second request"]);
		expect(targets.every((target) => target.hasCheckpoint)).toBe(true);

		const second = targets[1]!;
		const stats = await session.getRewindDiffStats(second.entryId);
		assert(stats, "second snapshot has diff stats");
		expect(stats.files.map((file) => file.filePath)).toEqual([join(cwd, "a.txt")]);
		expect(stats.files[0]!.insertions).toBeGreaterThan(0);
		expect(stats.files[0]!.deletions).toBeGreaterThan(0);
		expect(stats.files[0]!.willCreate).toBe(false);
		expect(stats.files[0]!.willDelete).toBe(false);

		const result = await session.rewind(second.entryId, { summarize: false, restoreCode: true });
		expect(result.cancelled).toBe(false);
		expect(result.editorText).toBe("second request");
		expect(result.restoreResult?.snapshotFound).toBe(true);
		expect(result.restoreResult?.filesChanged).toEqual([join(cwd, "a.txt")]);
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("changed once\n");
		expect(session.getRewindTargets().map((target) => target.text)).toEqual(["first request"]);

		// Conversation-only rewind leaves the files alone.
		writeFileSync(join(cwd, "a.txt"), "untouched on disk\n");
		const conversationOnly = await session.rewind(targets[0]!.entryId, {
			summarize: false,
			restoreCode: false,
		});
		expect(conversationOnly.restoreResult).toBeUndefined();
		expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("untouched on disk\n");
		expect(session.getRewindTargets()).toEqual([]);
	});

	it("removes files the checkpoint predates and recreates deleted ones", async () => {
		const { runtime, cwd, queue } = await createRuntimeWithFiles({ "keep.txt": "keep\n" });
		const session = runtime.session as PlusAgentSession;

		queue.push(
			fauxAssistantMessage([fauxToolCall("write", { path: "created.txt", content: "new\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("created"),
			fauxAssistantMessage([fauxToolCall("write", { path: "keep.txt", content: "gone later\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("overwrote"),
		);

		await session.prompt("create a file");
		await session.waitForIdle();
		const firstTarget = session.getRewindTargets()[0]!;
		await session.prompt("overwrite keep");
		await session.waitForIdle();
		expect(readFileSync(join(cwd, "created.txt"), "utf8")).toBe("new\n");

		// Rewind to the first prompt: created.txt is removed and keep.txt is back.
		const back = await session.rewind(firstTarget.entryId, { summarize: false });
		expect(back.restoreResult?.snapshotFound).toBe(true);
		expect(() => readFileSync(join(cwd, "created.txt"), "utf8")).toThrow();
		expect(readFileSync(join(cwd, "keep.txt"), "utf8")).toBe("keep\n");
	});

	it("exposes /rewind as a slash command", async () => {
		const { runtime } = await createRuntimeWithFiles({});
		const session = runtime.session as PlusAgentSession;
		const names = session.getSlashCommands().map((command) => command.name);
		expect(names).toContain("rewind");
	});
});
