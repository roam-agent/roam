// The SDK's per-directory profile memory: hosts resolve a session's profile
// with resolveProfileForDirectory (the CLI resolveLaunch precedence without
// --as), and session creation records cwd -> profile automatically when the
// agentDir is a materialized profile dir — the same contract the roam CLI
// launch follows (packages/plus-cli/src/coding-agent/main.ts).
//
// Isolated in its own file because hub config paths are read once at import
// time and must point at a temp dir here (same setup as
// profiles-custom-models.test.ts).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// PI_HUB_PI_DIR must be a DEDICATED temp root: profiles.json lives directly
// under it, so path.dirname(agentDir) would share $TMPDIR's profiles.json
// with every other run on the machine and leak state across runs.
const root = mkdtempSync(path.join(tmpdir(), "pi-hub-directory-"));
const agentDir = path.join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_HUB_PI_DIR = root;
process.env.PI_HUB_DIR = path.join(root, "pi-hub");

const hub = await import("@roam-agent/roam-hub");
const api = await import("../src/api.ts");

afterAll(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.PI_HUB_PI_DIR;
	delete process.env.PI_HUB_DIR;
	rmSync(root, { recursive: true, force: true });
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("resolveProfileForDirectory", () => {
	it("is undefined with no memory and no default (plain pi)", () => {
		expect(api.resolveProfileForDirectory("/work/none")).toBeUndefined();
	});

	it("falls back to the default, with the directory memory winning over it", () => {
		hub.addProfile("work", { provider: "anthropic", models: ["m1"], model: "m1" });
		hub.addProfile("other", { provider: "anthropic", models: ["m2"], model: "m2" });
		hub.setDefaultProfile("work");

		expect(api.resolveProfileForDirectory("/work/none")).toBe("work");
		hub.recordDirectoryProfile("/work/x", "other");
		expect(api.resolveProfileForDirectory("/work/x")).toBe("other");
		// Exact-directory match only.
		expect(api.resolveProfileForDirectory("/work/x/sub")).toBe("work");
	});

	it("ignores a memory whose profile no longer exists", () => {
		hub.recordDirectoryProfile("/work/stale", "ghost");
		expect(api.resolveProfileForDirectory("/work/stale")).toBe("work");
	});

	it("is undefined for a stale memory when no default is set", () => {
		hub.clearDefaultProfile();
		expect(api.resolveProfileForDirectory("/work/stale")).toBeUndefined();
	});
});

describe("profileNameForAgentDir", () => {
	it("maps a materialized profile dir back to its profile name", () => {
		expect(api.profileNameForAgentDir(hub.profileDirFor("work"))).toBe("work");
		expect(api.profileNameForAgentDir(makeTempDir("pi-hub-not-a-profile-"))).toBeUndefined();
	});
});

describe("session creation records the directory memory", () => {
	it("records cwd -> profile when agentDir is a profile dir, and nothing otherwise", async () => {
		const { registerFauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/compat");
		const faux = registerFauxProvider();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("ok")]);

		// No materialization needed: recording keys off the profile dir mapping
		// (profileDirFor), and materializeProfile would classify "m1" (network).
		hub.addProfile("session-prof", { provider: "anthropic", models: ["m1"], model: "m1" });
		const profileDir = hub.profileDirFor("session-prof");
		const cwd = makeTempDir("pi-hub-directory-cwd-");
		const plainCwd = makeTempDir("pi-hub-plain-cwd-");
		const plainAgentDir = makeTempDir("pi-hub-plain-agent-");

		const { AuthStorage } = await import("../../coding-agent/src/core/auth-storage.ts");
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await api.ModelRuntime.create({
			credentials: authStorage,
			modelsPath: path.join(agentDir, "faux-models.json"),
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

		const create = (sessionCwd: string, sessionAgentDir: string) =>
			api.createPlusAgentSession({
				cwd: sessionCwd,
				agentDir: sessionAgentDir,
				model,
				modelRuntime,
				sessionManager: api.SessionManager.inMemory(),
				settingsManager: api.SettingsManager.inMemory(),
			});

		const { session } = await create(cwd, profileDir);
		session.dispose();
		assert.equal(hub.getDirectoryProfile(cwd), "session-prof");
		// The memory feeds the resolution a host runs for the next session there.
		assert.equal(api.resolveProfileForDirectory(cwd), "session-prof");

		const { session: plainSession } = await create(plainCwd, plainAgentDir);
		plainSession.dispose();
		assert.equal(hub.getDirectoryProfile(plainCwd), undefined);

		faux.unregister();
	}, 30000);
});

describe("session creation on a profile dir", () => {
	it("runs on the shared dir with the profile's settings layer", async () => {
		// The host passes a profile dir as agentDir (the desktop opens one tab per
		// profile). The session must run on the shared agent dir — extensions,
		// skills, packages and sessions are the machine's — while settings, auth and
		// custom models come from the profile dir.
		const { registerFauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/compat");
		const faux = registerFauxProvider();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("ok")]);

		hub.addProfile("layer-prof", { provider: "anthropic", models: ["m1"], model: "m1" });
		const profileDir = hub.profileDirFor("layer-prof");
		const { mkdirSync, writeFileSync } = await import("node:fs");
		mkdirSync(profileDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		// Profile key from the profile dir, general key from the shared dir.
		writeFileSync(path.join(profileDir, "settings.json"), JSON.stringify({ defaultModel: "profile-model" }));
		writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 4321 }));

		const { AuthStorage } = await import("../../coding-agent/src/core/auth-storage.ts");
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await api.ModelRuntime.create({
			credentials: authStorage,
			modelsPath: path.join(agentDir, "faux-models-2.json"),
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

		const { session } = await api.createPlusAgentSession({
			cwd: makeTempDir("pi-hub-layer-cwd-"),
			agentDir: profileDir,
			model,
			modelRuntime,
			sessionManager: api.SessionManager.inMemory(),
		});
		try {
			// Both layers reach the same manager: profile key from the profile file,
			// general key from the shared agent dir.
			assert.equal(session.settingsManager.getDefaultModel(), "profile-model");
			assert.equal(session.settingsManager.getHttpIdleTimeoutMs(), 4321);
		} finally {
			session.dispose();
			faux.unregister();
		}
	}, 30000);
});
