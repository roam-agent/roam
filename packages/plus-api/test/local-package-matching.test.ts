/**
 * local-package-matching.test.ts — regression tests for the package-manager
 * wrapper (packages/plus/src/coding-agent/core/package-manager.ts).
 *
 * Settings persist local package sources relative to the scope's settings base
 * (the agent dir). Hosts embedding the SDK (pi-plus-desktop) pass the listed
 * source string back verbatim from a process whose cwd differs from that base;
 * upstream resolved the input against the manager's cwd only, so remove()
 * failed with "No matching package found". The update() case pins behavior
 * that was already correct (identity matching anchors at the settings base).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsManager } from "../../coding-agent/src/core/settings-manager.ts";
import { DefaultPackageManager } from "../../plus/src/coding-agent/core/package-manager.ts";

describe("package-manager wrapper: local source matching across cwds", () => {
	let tempDir: string;
	let agentDir: string;
	let packageManager: DefaultPackageManager;
	let settingsManager: SettingsManager;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "plus-pm-test-"));
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		settingsManager = SettingsManager.create(tempDir, agentDir);
		packageManager = new DefaultPackageManager({ cwd: tempDir, agentDir, settingsManager });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function installLocalPackage(name: string): Promise<string> {
		const pkgDir = join(tempDir, name);
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "index.ts"), "export default function() {}");
		packageManager.addSourceToSettings(pkgDir);
		// Persist so a second SettingsManager instance (the "other cwd" host) sees it.
		await settingsManager.flush();
		const stored = settingsManager.getGlobalSettings().packages?.[0];
		expect(typeof stored).toBe("string");
		return stored as string;
	}

	/** A host whose cwd is not the settings base the stored relative path is anchored to. */
	function managerFromOtherCwd(): { manager: DefaultPackageManager; settings: SettingsManager } {
		const otherCwd = join(tempDir, "elsewhere");
		mkdirSync(otherCwd, { recursive: true });
		const settings = SettingsManager.create(otherCwd, agentDir);
		return { manager: new DefaultPackageManager({ cwd: otherCwd, agentDir, settingsManager: settings }), settings };
	}

	it("removes a local package when the stored relative source is echoed back from a different cwd", async () => {
		const stored = await installLocalPackage("echoed-local-pkg");
		const { manager, settings } = managerFromOtherCwd();

		const removed = await manager.removeAndPersist(stored, { local: false });
		expect(removed).toBe(true);
		expect(settings.getGlobalSettings().packages ?? []).toHaveLength(0);
	});

	it("updates a local package when the stored relative source is passed from a different cwd", async () => {
		const stored = await installLocalPackage("update-echoed-local-pkg");
		const { manager } = managerFromOtherCwd();

		await expect(manager.update(stored)).resolves.toBeUndefined();
	});

	it("removes a local package when the input exactly equals the configured source string", () => {
		// A declaration stored relative to agentDir ("inside-agent-pkg") resolves
		// to a different path when interpreted against cwd (tempDir); the
		// verbatim-string rule must still match it.
		const pkgDir = join(agentDir, "inside-agent-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "index.ts"), "export default function() {}");
		packageManager.addSourceToSettings(pkgDir);
		expect(settingsManager.getGlobalSettings().packages).toEqual(["inside-agent-pkg"]);

		expect(packageManager.removeSourceFromSettings("inside-agent-pkg")).toBe(true);
	});

	it("still rejects an unrelated local path from another cwd", async () => {
		await installLocalPackage("configured-pkg");
		const { manager } = managerFromOtherCwd();

		expect(manager.removeSourceFromSettings("some-other-pkg")).toBe(false);
	});
});
