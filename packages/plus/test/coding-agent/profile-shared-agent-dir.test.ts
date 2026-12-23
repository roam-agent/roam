/**
 * Hub profiles are a settings overlay, not an agent dir: every resource and
 * package install tree lives in the shared base agent dir (~/.pi/agent). These
 * tests pin the two upstream-constructor wrappers that let a host keep passing
 * the profile dir as its agentDir:
 * - DefaultPackageManager resolves/installs npm and git packages under the base
 *   dir's npm/git trees.
 * - DefaultResourceLoader runs on the base dir and picks up base resources
 *   (SYSTEM.md etc.) while layering the profile's settings.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultPackageManager } from "../../../plus/src/coding-agent/core/package-manager.ts";
import { getProfileFilesLocation } from "../../../plus/src/coding-agent/core/profile-settings.ts";
import { DefaultResourceLoader } from "../../../plus/src/coding-agent/core/resource-loader.ts";
import { openSettingsManager } from "../../../plus/src/coding-agent/core/settings-manager.ts";

const ENV_KEYS = [
	"PI_HUB_PI_DIR",
	"PI_HUB_DIR",
	"ROAM_PROFILE_DIR",
	"ROAM_BASE_AGENT_DIR",
	"PI_CODING_AGENT_DIR",
] as const;

describe("hub-profile shared agent dir wrappers", () => {
	let tempDir: string;
	let profileDir: string;
	let baseDir: string;
	const previousEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
		tempDir = mkdtempSync(join(tmpdir(), "plus-profile-shared-"));
		process.env.PI_HUB_PI_DIR = tempDir;
		delete process.env.PI_HUB_DIR;
		delete process.env.ROAM_PROFILE_DIR;
		delete process.env.ROAM_BASE_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		profileDir = join(tempDir, "pi-hub", "profiles", "p1");
		baseDir = join(tempDir, "agent");
		mkdirSync(profileDir, { recursive: true });
		mkdirSync(baseDir, { recursive: true });
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			const value = previousEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("detects the profile dir and its shared base", () => {
		expect(getProfileFilesLocation(profileDir)).toEqual({ profileDir, baseDir });
	});

	it("DefaultPackageManager resolves npm and git packages from the shared base trees", () => {
		const npmPkg = join(baseDir, "npm", "node_modules", "shared-pkg");
		mkdirSync(npmPkg, { recursive: true });
		writeFileSync(join(npmPkg, "package.json"), JSON.stringify({ name: "shared-pkg", version: "1.0.0" }));
		const gitPkg = join(baseDir, "git", "github.com", "owner", "repo");
		mkdirSync(gitPkg, { recursive: true });
		writeFileSync(join(gitPkg, "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));

		const settingsManager = openSettingsManager(tempDir, profileDir);
		const manager = new DefaultPackageManager({ cwd: tempDir, agentDir: profileDir, settingsManager });

		expect(manager.getInstalledPath("npm:shared-pkg", "user")).toBe(npmPkg);
		expect(manager.getInstalledPath("git:github.com/owner/repo", "user")).toBe(gitPkg);
	});

	it("DefaultResourceLoader runs on the base dir and layers the profile settings", async () => {
		writeFileSync(join(baseDir, "SYSTEM.md"), "shared system prompt\n");
		// A file only in the profile dir must not become base agent state.
		writeFileSync(join(profileDir, "SYSTEM.md"), "profile system prompt\n");

		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: profileDir,
			noExtensions: true,
			noContextFiles: true,
		});
		await loader.reload();

		expect(loader.getSystemPrompt()).toContain("shared system prompt");
		expect(loader.getSystemPrompt()).not.toContain("profile system prompt");
	});
});
