import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../../src/types.ts";

let tmpDir: string;
let agentDir: string;
let savedBaseAgentDir: string | undefined;
let mat: typeof import("../../src/materializer.ts");

function setup() {
	vi.resetModules();
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-mat-test-"));
	// A profiled developer session exports the install's agent dir; without this a
	// sessions relocation would land there instead of in the test's agent dir.
	savedBaseAgentDir = process.env.ROAM_BASE_AGENT_DIR;
	delete process.env.ROAM_BASE_AGENT_DIR;
	process.env.PI_HUB_PI_DIR = tmpDir;
	process.env.PI_HUB_PROFILES_FILE = path.join(tmpDir, "profiles.json");
	process.env.PI_HUB_DIR = path.join(tmpDir, "pi-hub");
	process.env.PI_CODING_AGENT_DIR = path.join(tmpDir, "agent");
	agentDir = path.join(tmpDir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
}

async function load() {
	mat = await import("../../src/materializer.ts");
}

function teardown() {
	fs.rmSync(tmpDir, { recursive: true, force: true });
	delete process.env.PI_HUB_PI_DIR;
	delete process.env.PI_HUB_PROFILES_FILE;
	delete process.env.PI_HUB_DIR;
	delete process.env.PI_CODING_AGENT_DIR;
	if (savedBaseAgentDir === undefined) delete process.env.ROAM_BASE_AGENT_DIR;
	else process.env.ROAM_BASE_AGENT_DIR = savedBaseAgentDir;
}

const baseProfile: Profile = {
	provider: "kimi-coding",
	model: "kimi-for-coding",
	models: ["kimi-for-coding"],
	thinking: "high",
	token: "sk-test-token-1234567890",
	url: "https://proxy.example.com/coding",
};

describe("materializeProfile", () => {
	beforeEach(async () => {
		setup();
		await load();
	});
	afterEach(teardown);

	it("creates the profile dir and returns its path", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		expect(dir).toBe(path.join(tmpDir, "pi-hub", "profiles", "work"));
		expect(fs.existsSync(dir)).toBe(true);
	});

	it("writes auth.json with an api_key entry for the profile provider (0600)", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf-8"));
		expect(auth["kimi-coding"]).toEqual({ type: "api_key", key: "sk-test-token-1234567890" });
		const mode = fs.statSync(path.join(dir, "auth.json")).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	it("omits auth.json when the profile has no token", () => {
		const dir = mat.materializeProfile("oauth", { provider: "kimi-coding" });
		expect(fs.existsSync(path.join(dir, "auth.json"))).toBe(false);
	});

	it("preserves existing auth.json when the profile has no token", () => {
		// A provider login (`profile add -p`) writes OAuth credentials into the
		// profile's auth.json; re-materialization runs on every launch and must
		// not wipe them.
		const dir = mat.materializeProfile("oauth", { provider: "kimi-coding" });
		const authFile = path.join(dir, "auth.json");
		const credentials = { "kimi-coding": { type: "oauth", refresh: "r", access: "a", expires: 1 } };
		fs.writeFileSync(authFile, JSON.stringify(credentials));

		mat.materializeProfile("oauth", { provider: "kimi-coding" });
		expect(JSON.parse(fs.readFileSync(authFile, "utf-8"))).toEqual(credentials);
	});

	it("keys auth.json under the agent defaultProvider when the profile has no provider", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "kimi-coding" }));
		const dir = mat.materializeProfile("implicit", { model: "kimi-k2.7", token: "tok-123" });
		const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf-8"));
		expect(auth["kimi-coding"]).toEqual({ type: "api_key", key: "tok-123" });
	});

	it("keys auth.json under the provider/model id prefix when present", () => {
		const dir = mat.materializeProfile("prefixed", { model: "openai/gpt-4o", token: "tok-123" });
		const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf-8"));
		expect(auth.openai).toEqual({ type: "api_key", key: "tok-123" });
	});

	it("warns and skips auth.json when no provider can be determined", () => {
		const errors: string[] = [];
		const origError = console.error;
		console.error = (...a: unknown[]) => errors.push(a.join(" "));
		try {
			const dir = mat.materializeProfile("noprovider", { model: "m", token: "tok-123" });
			expect(fs.existsSync(path.join(dir, "auth.json"))).toBe(false);
			expect(errors.some((e) => e.includes("no provider could be determined"))).toBe(true);
		} finally {
			console.error = origError;
		}
	});

	it("writes models.json under the agent defaultProvider when the profile has no provider", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "kimi-coding" }));
		const dir = mat.materializeProfile("implicit-url", { model: "kimi-k2.7", url: "https://api.kimi.com/coding/" });
		const models = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf-8"));
		expect(models).toEqual({ providers: { "kimi-coding": { baseUrl: "https://api.kimi.com/coding/" } } });
	});

	it("writes settings.json with provider/model/thinking defaults", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.defaultProvider).toBe("kimi-coding");
		expect(settings.defaultModel).toBe("kimi-for-coding");
		expect(settings.defaultThinkingLevel).toBe("high");
	});

	it("does not bake general agent settings into the profile copy", () => {
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", defaultProvider: "google", someHook: { x: 1 } }),
		);
		const dir = mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		// General keys are read live from the agent settings at runtime.
		expect(settings.theme).toBeUndefined();
		expect(settings.someHook).toBeUndefined();
		expect(settings.defaultProvider).toBe("kimi-coding");
	});

	it("does not inherit source defaultProvider/defaultModel/defaultThinkingLevel when the profile lacks them", () => {
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				theme: "dark",
				defaultProvider: "kimi-coding",
				defaultModel: "kimi-for-coding",
				defaultThinkingLevel: "high",
			}),
		);
		const dir = mat.materializeProfile("bare", { token: "tok-123" });
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.theme).toBeUndefined();
		expect(settings.defaultProvider).toBeUndefined();
		expect(settings.defaultModel).toBeUndefined();
		expect(settings.defaultThinkingLevel).toBeUndefined();
	});

	it("lets an explicit profile.settings defaultProvider/defaultModel through", () => {
		const dir = mat.materializeProfile("custom", {
			settings: { defaultProvider: "google", defaultModel: "gemini-2.5-pro" },
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.defaultProvider).toBe("google");
		expect(settings.defaultModel).toBe("gemini-2.5-pro");
	});

	it("scopes enabledModels to a multi-model profile's models", () => {
		const dir = mat.materializeProfile("multi", { ...baseProfile, models: ["m-two", "m-one", "m-three"] });
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.enabledModels).toEqual(["m-two", "m-one", "m-three"]);
		expect(settings.defaultModel).toBe("m-two");
	});

	it("declares the single model as enabledModels scope for a single-model profile", () => {
		// Without a scope of its own, a stale agent-layer enabledModels (from an
		// earlier multi-model profile) would outrank defaultModel at startup:
		// pi's initial model selection prefers the first scoped model.
		const dir = mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.enabledModels).toEqual(["kimi-for-coding"]);
	});

	it("overrides a stale agent-layer enabledModels instead of inheriting it", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["other-a", "other-b"] }));
		const dir = mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.enabledModels).toEqual(["kimi-for-coding"]);
	});

	it("prefers the declared default model over an inconsistent models list head", () => {
		// A host editing `models` directly can leave `model` out of position 1;
		// the declared default must still win, or an unresolvable list head
		// silently demotes the profile to the provider's built-in model.
		const dir = mat.materializeProfile("drift", {
			...baseProfile,
			model: "m-one",
			models: ["m-two", "m-one", "m-three"],
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.defaultModel).toBe("m-one");
		expect(settings.enabledModels).toEqual(["m-two", "m-one", "m-three"]);
	});

	it("rescopes a stale enabledModels when the profile shrinks to one model", () => {
		const multi = { ...baseProfile, models: ["m-two", "m-one"] };
		const dir = mat.materializeProfile("work", multi);
		const profileSettings = path.join(dir, "settings.json");
		// Selector persistence writes enabledModels into the profile layer.
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.enabledModels = ["m-two", "m-one"];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		mat.materializeProfile("work", { ...baseProfile, models: ["m-two"] });
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.enabledModels).toEqual(["m-two"]);
	});

	it("lets an explicit profile.settings enabledModels win over the model list", () => {
		const dir = mat.materializeProfile("custom", {
			...baseProfile,
			models: ["m-two", "m-one"],
			settings: { enabledModels: ["kimi-coding/*"] },
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.enabledModels).toEqual(["kimi-coding/*"]);
	});

	it("carries the outer ~/.pi settings.json skills key when agent settings lack it", () => {
		fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({ skills: ["~/.claude/skills"] }));
		const dir = mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.skills).toEqual(["~/.claude/skills"]);
	});

	it("writes profile.settings overrides into the profile layer without copying the rest", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", notify: true }));
		const dir = mat.materializeProfile("work", {
			...baseProfile,
			settings: { theme: "light", nested: { a: 1 } },
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		// Declared overrides land in the profile file (they win at read time);
		// undeclared general keys are not copied there.
		expect(settings.theme).toBe("light");
		expect(settings.nested).toEqual({ a: 1 });
		expect(settings.notify).toBeUndefined();
		// Source file untouched
		const source = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(source.theme).toBe("dark");
		expect(source.nested).toBeUndefined();
	});

	it("keeps a null profile.settings key out of the profile layer", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", keep: 1 }));
		const dir = mat.materializeProfile("work", {
			...baseProfile,
			settings: { theme: null },
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.theme).toBeUndefined();
		expect(settings.keep).toBeUndefined();
	});

	it("lets the provider/model/thinking fields win over profile.settings for their keys", () => {
		const dir = mat.materializeProfile("work", {
			...baseProfile,
			settings: { defaultModel: "other-model", extra: "x" },
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.defaultModel).toBe("kimi-for-coding");
		expect(settings.extra).toBe("x");
	});

	it("preserves pi runtime profile state from the existing profile settings.json", () => {
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", lastChangelogVersion: "0.80.0", packages: ["npm:old"] }),
		);
		const dir = mat.materializeProfile("work", baseProfile);
		// Simulate pi's write routing under layering: profile-key state persisted
		// into the profile file, general state into the agent settings.
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.defaultModel = "kimi-other";
		fs.writeFileSync(profileSettings, JSON.stringify(existing));
		const sourcePath = path.join(agentDir, "settings.json");
		const source = JSON.parse(fs.readFileSync(sourcePath, "utf-8"));
		source.theme = "claude-code-light/claude-code-dark-ansi";
		source.lastChangelogVersion = "0.85.1";
		source.tuiMode = "fullscreen";
		fs.writeFileSync(sourcePath, JSON.stringify(source));

		// Re-materialize: the profile's own model selection survives (it is not
		// reset from the profile.model declaration unless that declares a model…
		// baseProfile.models declares kimi-for-coding, so it wins for its key),
		// but the general state in the agent settings is left alone.
		mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.defaultModel).toBe("kimi-for-coding");
		const afterSource = JSON.parse(fs.readFileSync(sourcePath, "utf-8"));
		expect(afterSource.theme).toBe("claude-code-light/claude-code-dark-ansi");
		expect(afterSource.lastChangelogVersion).toBe("0.85.1");
		expect(afterSource.tuiMode).toBe("fullscreen");
		expect(afterSource.packages).toEqual(["npm:old"]);
	});

	it("keeps profile-persisted defaultModel/defaultThinkingLevel when the profile does not declare them", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
		const dir = mat.materializeProfile("loose", { provider: "kimi-coding", token: "tok" });
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.defaultModel = "kimi-selected-at-runtime";
		existing.defaultThinkingLevel = "medium";
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		mat.materializeProfile("loose", { provider: "kimi-coding", token: "tok" });
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.defaultProvider).toBe("kimi-coding");
		expect(settings.defaultModel).toBe("kimi-selected-at-runtime");
		expect(settings.defaultThinkingLevel).toBe("medium");
		// Profile-scoped: the runtime thinking level must not leak into the agent settings.
		const source = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(source.defaultThinkingLevel).toBeUndefined();
	});

	it("migrates legacy baked general keys into the agent settings, agent wins on conflict", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
		const dir = mat.materializeProfile("work", baseProfile);
		// Simulate a pre-layering profile copy with baked general keys (and pi
		// edits made under the old regime that never reached the agent settings).
		const profileSettings = path.join(dir, "settings.json");
		fs.writeFileSync(
			profileSettings,
			JSON.stringify({
				theme: "baked-stale",
				editorPaddingX: 2,
				modelThinkingLevels: { "kimi-coding/kimi-for-coding": "low" },
				defaultProvider: "kimi-coding",
				defaultModel: "kimi-for-coding",
			}),
		);

		mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.theme).toBeUndefined();
		expect(settings.editorPaddingX).toBeUndefined();
		expect(settings.modelThinkingLevels).toBeUndefined();
		expect(settings.defaultProvider).toBe("kimi-coding");
		expect(settings.defaultModel).toBe("kimi-for-coding");

		const source = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		// Conflict (theme): the agent file is the live general store and wins.
		expect(source.theme).toBe("dark");
		// Absent there: migrated so the pi-era value is not lost.
		expect(source.editorPaddingX).toBe(2);
		expect(source.modelThinkingLevels).toEqual({ "kimi-coding/kimi-for-coding": "low" });
	});

	it("adopts pi-written packages edits into the source on re-materialization", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", packages: ["npm:old"] }));
		const dir = mat.materializeProfile("work", baseProfile);
		// Simulate `roam install` under the profile: the package lands in the
		// shared npm dir, and pi persists the new source into the profile copy
		// (e.g. the process died before the exit sync could write it back)
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.packages = ["npm:old", "npm:new"];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		mat.materializeProfile("work", baseProfile);
		const sourceSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(sourceSettings.packages).toEqual(["npm:old", "npm:new"]);
		// the adopted packages list is pruned from the profile copy (general key)
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.packages).toBeUndefined();
	});

	it("prunes legacy baked profile keys on re-materialization, agent settings are the general store", () => {
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", statusbar: { enabled: false } }),
		);
		const dir = mat.materializeProfile("work", baseProfile);
		// Hand-write a pre-layering baked profile copy: general keys plus the
		// user's old-regime edits (theme/statusbar changed in the profile file).
		const profileSettings = path.join(dir, "settings.json");
		fs.writeFileSync(
			profileSettings,
			JSON.stringify({
				theme: "claude-code-dark",
				statusbar: { enabled: true, preset: "full" },
				customKey: { any: "thing" },
				defaultProvider: "kimi-coding",
				defaultModel: "kimi-for-coding",
				defaultThinkingLevel: "high",
			}),
		);

		// User edits the agent settings — under layering the agent file is the
		// live general store: conflicting baked keys are dropped, keys missing
		// there are migrated.
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ theme: "light", statusbar: { enabled: false } }),
		);
		mat.materializeProfile("work", baseProfile);
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.theme).toBeUndefined();
		expect(settings.statusbar).toBeUndefined();
		expect(settings.customKey).toBeUndefined();
		expect(settings.defaultProvider).toBe("kimi-coding");
		expect(settings.defaultModel).toBe("kimi-for-coding");
		expect(settings.defaultThinkingLevel).toBe("high");

		const source = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(source.theme).toBe("light");
		expect(source.statusbar).toEqual({ enabled: false });
		expect(source.customKey).toEqual({ any: "thing" });
	});

	it("lets profile packages edits win over concurrent source edits (last writer wins)", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:a"] }));
		const dir = mat.materializeProfile("work", baseProfile);
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.packages = ["npm:a", "npm:b"];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		// Source edited concurrently (e.g. plain `pi remove` in another shell)
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:a", "npm:c"] }));
		mat.materializeProfile("work", baseProfile);
		// The profile-side edit is newer, so it is adopted; npm:c is dropped
		const sourceSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(sourceSettings.packages).toEqual(["npm:a", "npm:b"]);
	});

	it("does not bake hooks into the profile copy; an explicit profile.settings hooks entry survives", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ hooks: { sessionStart: "echo hi" } }));
		// hooks is a general key: live from the agent settings at runtime, not
		// replicated into the profile copy.
		const dir = mat.materializeProfile("work", baseProfile);
		const profileSettings = path.join(dir, "settings.json");
		let settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.hooks).toBeUndefined();

		// A stale hooks copy baked by an older hub version is pruned (the agent
		// settings already have the key), so base edits reach the profile live.
		settings.hooks = { sessionStart: "echo stale" };
		fs.writeFileSync(profileSettings, JSON.stringify(settings));
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ hooks: { sessionStart: "echo updated" } }),
		);
		mat.materializeProfile("work", baseProfile);
		settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.hooks).toBeUndefined();

		// An explicit per-profile hooks override stays in the profile layer and
		// wins at read time.
		mat.materializeProfile("work", { ...baseProfile, settings: { hooks: { sessionStart: "echo profile" } } });
		settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.hooks).toEqual({ sessionStart: "echo profile" });
	});

	it("lets profile.settings overrides win over preserved profile settings", () => {
		const dir = mat.materializeProfile("work", {
			...baseProfile,
			settings: { theme: "light" },
		});
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.theme = "claude-code-dark";
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		mat.materializeProfile("work", { ...baseProfile, settings: { theme: "light" } });
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.theme).toBe("light");
	});

	it("regenerates the profile layer when the existing profile settings.json is corrupt", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
		const dir = mat.materializeProfile("work", baseProfile);
		const profileSettings = path.join(dir, "settings.json");
		fs.writeFileSync(profileSettings, "{ not json");

		expect(() => mat.materializeProfile("work", baseProfile)).not.toThrow();
		const settings = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		expect(settings.theme).toBeUndefined();
		expect(settings.defaultProvider).toBe("kimi-coding");
		expect(settings.defaultModel).toBe("kimi-for-coding");
	});

	it("writes models.json with a baseUrl override for the profile provider", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		const models = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf-8"));
		expect(models).toEqual({ providers: { "kimi-coding": { baseUrl: "https://proxy.example.com/coding" } } });
	});

	it("removes a stale models.json when the profile url is removed", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		expect(fs.existsSync(path.join(dir, "models.json"))).toBe(true);
		mat.writeModelsFile(dir, { provider: "kimi-coding", token: "t" });
		expect(fs.existsSync(path.join(dir, "models.json"))).toBe(false);
	});

	it("materializes a settings-only profile dir", () => {
		// A profile dir holds the profile's own files and nothing else. A run of the
		// profile executes ON the shared agent dir (ROAM_PROFILE_DIR redirects only
		// these files), so there is nothing to alias and nothing to keep in sync.
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "AGENTS.md"), "# agents");

		const dir = mat.materializeProfile("work", baseProfile);

		const names = fs.readdirSync(dir);
		expect(names).not.toContain("extensions");
		expect(names).not.toContain("AGENTS.md");
		for (const name of names) {
			expect(fs.lstatSync(path.join(dir, name)).isSymbolicLink()).toBe(false);
		}
	});

	it("keeps the profile's settings layer profile-local", () => {
		fs.writeFileSync(path.join(agentDir, "settings.json"), '{"theme":"dark"}');
		fs.writeFileSync(path.join(agentDir, "auth.json"), "{}");
		fs.writeFileSync(path.join(agentDir, "models.json"), "{}");
		const dir = mat.materializeProfile("work", baseProfile);

		// Provider/url/key/models are the reason profiles exist: those files stay
		// real files owned by the profile, and the base copies never leak in.
		for (const name of ["settings.json", "auth.json", "models.json"]) {
			const file = path.join(dir, name);
			expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
			const text = fs.readFileSync(file, "utf-8");
			expect(text).not.toContain("dark");
		}
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.defaultProvider).toBe("kimi-coding");
	});

	it("retires the aliases an older build left in the profile dir", () => {
		// Layout the linking builds produced: a symlink per machine entry. A run no
		// longer reads them, and the content is the source's, so they are unlinked.
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "extensions", "e.ts"), "// e");
		fs.writeFileSync(path.join(agentDir, "AGENTS.md"), "# agents");
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(path.join(agentDir, "extensions"), path.join(dir, "extensions"), "junction");
		fs.symlinkSync(path.join(agentDir, "AGENTS.md"), path.join(dir, "AGENTS.md"), "junction");

		mat.materializeProfile("work", baseProfile);

		expect(fs.readdirSync(dir)).not.toContain("extensions");
		expect(fs.readdirSync(dir)).not.toContain("AGENTS.md");
		// The source keeps its content: retiring is not deleting.
		expect(fs.readFileSync(path.join(agentDir, "extensions", "e.ts"), "utf-8")).toBe("// e");
		expect(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf-8")).toBe("# agents");
	});

	it("adopts a profile-only entry into the shared agent dir", () => {
		// State an older build wrote while no share existed (a junction that fell
		// back to a copy, or a machine-global file written into the profile) is
		// the install's, not the profile's: move it into the shared dir.
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "cc-ui-banner.json"), '{"hidden":true}');

		mat.materializeProfile("work", baseProfile);

		expect(fs.readFileSync(path.join(agentDir, "cc-ui-banner.json"), "utf-8")).toBe('{"hidden":true}');
		expect(fs.existsSync(path.join(dir, "cc-ui-banner.json"))).toBe(false);
	});

	it("leaves a leftover alone when the shared dir already has the name", () => {
		// Never overwrite and never delete: the shared file is authoritative, the
		// leftover may still hold something nobody else has, so it stays for the
		// user to reconcile.
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "ntfy-notifier.json"), '{"topic":"old"}');
		fs.writeFileSync(path.join(agentDir, "ntfy-notifier.json"), '{"topic":"new"}');

		mat.materializeProfile("work", baseProfile);

		expect(fs.readFileSync(path.join(agentDir, "ntfy-notifier.json"), "utf-8")).toBe('{"topic":"new"}');
		expect(fs.readFileSync(path.join(dir, "ntfy-notifier.json"), "utf-8")).toBe('{"topic":"old"}');
	});

	it("drops an empty leftover directory", () => {
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "webui"), { recursive: true });

		mat.materializeProfile("work", baseProfile);

		expect(fs.existsSync(path.join(dir, "webui"))).toBe(false);
		expect(fs.existsSync(path.join(agentDir, "webui"))).toBe(false);
	});

	it("keeps a link that points outside the shared agent dir", () => {
		// A link the user made deliberately (a custom store) is not hub's to clear.
		const custom = path.join(tmpDir, "my-extensions");
		fs.mkdirSync(custom, { recursive: true });
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(custom, path.join(dir, "extensions"), "junction");

		mat.materializeProfile("work", baseProfile);

		expect(fs.readlinkSync(path.join(dir, "extensions"))).toBe(custom);
	});

	it("unlinks a sessions link left by an earlier version", () => {
		fs.mkdirSync(path.join(tmpDir, "agent", "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(tmpDir, "agent", "sessions", "--proj--", "s.jsonl"), "{}\n");
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(path.join(tmpDir, "agent", "sessions"), path.join(dir, "sessions"), "junction");

		mat.materializeProfile("work", baseProfile);

		expect(fs.existsSync(path.join(dir, "sessions"))).toBe(false);
		expect(fs.existsSync(path.join(agentDir, "sessions", "--proj--", "s.jsonl"))).toBe(true);
	});

	it("merges a session partition that exists on both sides", () => {
		// The bug this fixes: moving one partition at a time skipped a partition the
		// source already had, hiding every transcript that partition's profile copy
		// held (11 sessions dated after an earlier partial move).
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", "--proj--", "profile-only.jsonl"), '{"p":true}');
		fs.mkdirSync(path.join(agentDir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "sessions", "--proj--", "source-only.jsonl"), '{"s":true}');

		mat.materializeProfile("work", baseProfile);

		expect(fs.existsSync(path.join(agentDir, "sessions", "--proj--", "profile-only.jsonl"))).toBe(true);
		expect(fs.existsSync(path.join(agentDir, "sessions", "--proj--", "source-only.jsonl"))).toBe(true);
		expect(fs.existsSync(path.join(dir, "sessions"))).toBe(false);
	});

	it("keeps a profile sessions copy when the source already holds that name", () => {
		// Adoption must never overwrite a transcript: on a name conflict the
		// profile copy stays for the user to merge.
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", "--proj--", "same.jsonl"), '{"profile":true}');
		fs.mkdirSync(path.join(agentDir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "sessions", "--proj--", "same.jsonl"), '{"source":true}');

		mat.materializeProfile("work", baseProfile);

		expect(fs.readFileSync(path.join(agentDir, "sessions", "--proj--", "same.jsonl"), "utf-8")).toBe(
			'{"source":true}',
		);
		expect(fs.readFileSync(path.join(dir, "sessions", "--proj--", "same.jsonl"), "utf-8")).toBe('{"profile":true}');
	});

	it("moves sessions to the install a nested launch belongs to", () => {
		// `pi --as x -- roam run y`: the parent run already points the agent dir at
		// its install, and the transcripts of the child belong there too.
		const install = fs.mkdtempSync(path.join(tmpDir, "install-"));
		process.env.ROAM_BASE_AGENT_DIR = install;
		const dir = path.join(tmpDir, "pi-hub", "profiles", "other");
		fs.mkdirSync(path.join(dir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", "--proj--", "s.jsonl"), "{}\n");

		mat.materializeProfile("other", baseProfile);

		expect(fs.existsSync(path.join(dir, "sessions"))).toBe(false);
		expect(fs.existsSync(path.join(install, "sessions", "--proj--", "s.jsonl"))).toBe(true);
		expect(fs.existsSync(path.join(agentDir, "sessions"))).toBe(false);
	});

	it("drains profile-isolated memory and tasks into the source", () => {
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "memory", "--a-b--"), { recursive: true });
		fs.writeFileSync(path.join(dir, "memory", "--a-b--", "note.md"), "note");
		fs.mkdirSync(path.join(dir, "tasks", "list-1"), { recursive: true });
		fs.writeFileSync(path.join(dir, "tasks", "list-1", "1.json"), "{}");
		fs.mkdirSync(path.join(agentDir, "memory", "--a-b--"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "memory", "--a-b--", "shared.md"), "shared");

		mat.materializeProfile("work", baseProfile);

		// Both projects' notes survive, nothing is overwritten, and the profile
		// path is gone (a run reads the shared dir now).
		expect(fs.readFileSync(path.join(agentDir, "memory", "--a-b--", "note.md"), "utf-8")).toBe("note");
		expect(fs.readFileSync(path.join(agentDir, "memory", "--a-b--", "shared.md"), "utf-8")).toBe("shared");
		expect(fs.existsSync(path.join(agentDir, "tasks", "list-1", "1.json"))).toBe(true);
		expect(fs.existsSync(path.join(dir, "memory"))).toBe(false);
	});

	it("drains a leftover profile plans dir", () => {
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "plans"), { recursive: true });
		fs.writeFileSync(path.join(dir, "plans", "plan-1.md"), "# plan");

		mat.materializeProfile("work", baseProfile);

		expect(fs.readFileSync(path.join(agentDir, "plans", "plan-1.md"), "utf-8")).toBe("# plan");
		expect(fs.existsSync(path.join(dir, "plans"))).toBe(false);
	});

	it("unions profile trust decisions into the shared trust.json", () => {
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "trust.json"), JSON.stringify({ "/profile-only": true, "/both": false }));
		fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ "/both": true }));

		mat.materializeProfile("work", baseProfile);

		const trust = JSON.parse(fs.readFileSync(path.join(agentDir, "trust.json"), "utf-8"));
		expect(trust).toEqual({ "/profile-only": true, "/both": true });
		expect(fs.existsSync(path.join(dir, "trust.json"))).toBe(false);
	});

	it("is idempotent", () => {
		mat.materializeProfile("work", baseProfile);
		const dir = mat.materializeProfile("work", baseProfile);
		expect(fs.existsSync(path.join(dir, "auth.json"))).toBe(true);
		expect(fs.existsSync(path.join(dir, "settings.json"))).toBe(true);
	});
});

describe("retireProfileShare guards", () => {
	beforeEach(() => {
		setup();
	});
	afterEach(teardown);

	it("is a no-op when the profile dir does not exist", async () => {
		// A stored profile this machine never materialized: retiring must not
		// create its dir, only materialization or an actual run may do that.
		await load();
		const missing = path.join(tmpDir, "pi-hub", "profiles", "ghost");
		mat.retireProfileShare(missing);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("is a no-op when the agent dir is the profile dir (nested launch)", async () => {
		// `pi --as x -- roam run y`: PI_CODING_AGENT_DIR already points at the
		// profile dir, so the entries ARE the install's own content. Retiring them
		// would delete it.
		const dir = path.join(tmpDir, "pi-hub", "profiles", "kimi");
		fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(dir, "extensions", "parent-ext.ts"), "// parent");
		process.env.PI_CODING_AGENT_DIR = dir;
		await load();

		mat.retireProfileShare(dir);

		expect(fs.existsSync(path.join(dir, "extensions", "parent-ext.ts"))).toBe(true);
	});
});

describe("syncProfilePackagesToSource", () => {
	beforeEach(async () => {
		setup();
		await load();
	});
	afterEach(teardown);

	function writeSourceSettings(settings: unknown): void {
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
	}

	it("copies the profile packages into the source, preserving other source keys", () => {
		writeSourceSettings({ theme: "dark", packages: ["npm:a", "npm:b"] });
		const dir = mat.materializeProfile("work", baseProfile);
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.packages = ["npm:a"];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		expect(mat.syncProfilePackagesToSource(dir)).toBe(true);
		const sourceSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(sourceSettings.packages).toEqual(["npm:a"]);
		expect(sourceSettings.theme).toBe("dark");
	});

	it("leaves the source packages alone when the profile copy declares none", () => {
		writeSourceSettings({ packages: ["npm:a"] });
		const dir = mat.materializeProfile("work", baseProfile);
		// Materialized copies carry no `packages` key (it is a general key); a
		// legacy copy without one never configured packages either. Neither is a
		// removal, and syncing it as one would wipe the shared list.
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		delete existing.packages;
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		expect(mat.syncProfilePackagesToSource(dir)).toBe(false);
		const sourceSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(sourceSettings.packages).toEqual(["npm:a"]);
	});

	it("clears the source packages when the profile copy declares an empty list", () => {
		writeSourceSettings({ packages: ["npm:a"] });
		const dir = mat.materializeProfile("work", baseProfile);
		// pi writes an explicit `[]` when the last package is removed.
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.packages = [];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));

		expect(mat.syncProfilePackagesToSource(dir)).toBe(true);
		const sourceSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"));
		expect(sourceSettings.packages).toEqual([]);
	});

	it("is a no-op when the packages already match", () => {
		writeSourceSettings({ packages: ["npm:a"] });
		const dir = mat.materializeProfile("work", baseProfile);
		// Legacy copy state: the profile file still carries the matching list.
		const profileSettings = path.join(dir, "settings.json");
		const existing = JSON.parse(fs.readFileSync(profileSettings, "utf-8"));
		existing.packages = ["npm:a"];
		fs.writeFileSync(profileSettings, JSON.stringify(existing));
		const sourcePath = path.join(agentDir, "settings.json");
		const before = fs.readFileSync(sourcePath, "utf-8");

		expect(mat.syncProfilePackagesToSource(dir)).toBe(false);
		expect(fs.readFileSync(sourcePath, "utf-8")).toBe(before);
	});

	it("returns false when the source settings file does not exist", () => {
		const dir = mat.materializeProfile("work", baseProfile);
		expect(mat.syncProfilePackagesToSource(dir)).toBe(false);
	});
});

describe("removeProfileDir", () => {
	beforeEach(async () => {
		setup();
		await load();
	});
	afterEach(teardown);

	it("removes the profile dir without following symlinks", () => {
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		const dir = mat.materializeProfile("work", baseProfile);
		expect(fs.existsSync(path.join(agentDir, "extensions"))).toBe(true);

		mat.removeProfileDir("work");
		expect(fs.existsSync(dir)).toBe(false);
		expect(fs.existsSync(path.join(agentDir, "extensions"))).toBe(true);
	});

	it("adopts profile sessions before deleting the profile dir", () => {
		// A profile dir still holding real transcripts (an un-migrated layout) must
		// not take the history with it: the delete relocates them into the source.
		const dir = path.join(tmpDir, "pi-hub", "profiles", "work");
		fs.mkdirSync(path.join(dir, "sessions", "--proj--"), { recursive: true });
		fs.writeFileSync(path.join(dir, "sessions", "--proj--", "orphan.jsonl"), "{}");

		mat.removeProfileDir("work");

		expect(fs.existsSync(dir)).toBe(false);
		expect(fs.existsSync(path.join(agentDir, "sessions", "--proj--", "orphan.jsonl"))).toBe(true);
	});

	it("is a no-op for a missing profile dir", () => {
		expect(() => mat.removeProfileDir("ghost")).not.toThrow();
	});
});

describe("writeModelsFile custom models", () => {
	beforeEach(async () => {
		setup();
		await load();
	});
	afterEach(teardown);

	it("writes custom model definitions together with the baseUrl override", () => {
		const dir = mat.materializeProfile("work", {
			provider: "kimi-coding",
			token: "t",
			url: "https://proxy.example.com/coding",
			models: [{ id: "my-model", contextWindow: 32000 }, "kimi-for-coding"],
			model: "my-model",
		});
		expect(JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf-8"))).toEqual({
			providers: {
				"kimi-coding": {
					baseUrl: "https://proxy.example.com/coding",
					models: [{ id: "my-model", contextWindow: 32000 }],
				},
			},
		});
	});

	it("writes custom models without a url override", () => {
		const dir = mat.materializeProfile("work", {
			provider: "kimi-coding",
			token: "t",
			models: [{ id: "my-model" }],
			model: "my-model",
		});
		expect(JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf-8"))).toEqual({
			providers: { "kimi-coding": { models: [{ id: "my-model" }] } },
		});
	});

	it("removes models.json when the profile ends up with neither url nor custom models", () => {
		const dir = mat.materializeProfile("work", {
			provider: "kimi-coding",
			token: "t",
			models: [{ id: "my-model" }],
			model: "my-model",
		});
		expect(fs.existsSync(path.join(dir, "models.json"))).toBe(true);
		mat.writeModelsFile(dir, { provider: "kimi-coding", token: "t" });
		expect(fs.existsSync(path.join(dir, "models.json"))).toBe(false);
	});

	it("warns and skips when custom models exist but no provider can be determined", () => {
		const dir = mat.materializeProfile("work", { models: [{ id: "my-model" }], model: "my-model" });
		expect(fs.existsSync(path.join(dir, "models.json"))).toBe(false);
	});

	it("resolves the provider from a custom model's provider/model id prefix", () => {
		expect(
			mat.resolveEffectiveProvider({ models: [{ id: "acme/custom-model" }], model: "acme/custom-model" }, {}),
		).toBe("acme");
	});

	it("scopes enabledModels to the plain ids of custom models", () => {
		const dir = mat.materializeProfile("work", {
			provider: "kimi-coding",
			token: "t",
			models: [{ id: "my-model", contextWindow: 32000 }, "kimi-for-coding"],
			model: "my-model",
		});
		const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf-8"));
		expect(settings.enabledModels).toEqual(["my-model", "kimi-for-coding"]);
		expect(settings.defaultModel).toBe("my-model");
	});
});
