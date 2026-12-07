// Command-line wiring of the roam entry (plus-cli/src/coding-agent/main.ts):
// hub resolves and strips the launch-only `--as` flag before pi parses the
// command line, and `roam import` is taken off that same resolved line.
//
// Regression tests for the `roam import` rework handing pi the raw args: `--as`
// then leaked through as an unknown option, and an `import` behind `--as` was
// not recognized at all.
//
// Runs the real CLI entry from sources (loader/run-plus.mjs) under an isolated
// hub root, so profile lookup, materialization and pi's arg parsing are all the
// ones a launch would use.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SessionManager } from "../../../plus/src/coding-agent/core/session-manager.ts";
import { writeSessionArchive } from "../../../plus/src/coding-agent/core/session-share.ts";

const repoRoot = resolve(__dirname, "../../../..");
const cliPath = join(repoRoot, "packages/plus-cli/loader/run-plus.mjs");

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Launch {
	stdout: string;
	stderr: string;
	code: number | null;
}

/**
 * An isolated hub root with one profile, plus the cwd to launch from. The cwd
 * must be its own directory: launching records the profile as the directory's
 * remembered profile, so sharing it across cases would couple them.
 */
function createHub(profile: string): { root: string; cwd: string } {
	// Real paths: the child resolves its own cwd, which on macOS turns /var into
	// /private/var and would stop matching the recorded directory.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "roam-launch-")));
	tempDirs.push(root);
	const cwd = join(root, "work");
	mkdirSync(join(root, "agent"), { recursive: true });
	mkdirSync(join(root, "pi-hub"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(
		join(root, "profiles.json"),
		`${JSON.stringify({ profiles: { [profile]: { provider: "anthropic", models: ["claude-sonnet-4-5"] } } })}\n`,
	);
	return { root, cwd };
}

/** An archive written into the hub root, i.e. a session shared from another roam. */
function writeDump(root: string): string {
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "hello import" }], timestamp: Date.now() });
	return writeSessionArchive(manager);
}

function runRoam(root: string, cwd: string, args: string[]): Promise<Launch> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_HUB_PI_DIR: root,
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_HUB_DIR: join(root, "pi-hub"),
		PI_OFFLINE: "1",
	};
	const child = spawn(process.execPath, [cliPath, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	return new Promise((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ stdout, stderr, code }));
	});
}

describe("roam --as", () => {
	it("strips the flag before pi parses the command line", async () => {
		const { root, cwd } = createHub("work");
		const launch = await runRoam(root, cwd, ["--as", "work", "-h"]);

		expect(launch.code).toBe(0);
		expect(launch.stderr).not.toContain("Unknown option");
		expect(launch.stdout).toContain("Usage:");
		// The selected profile is materialized into its isolated agent dir.
		expect(existsSync(join(root, "pi-hub", "profiles", "work"))).toBe(true);
	}, 30_000);

	it("accepts the --as=<profile> form", async () => {
		const { root, cwd } = createHub("work");
		const launch = await runRoam(root, cwd, ["--as=work", "-h"]);

		expect(launch.code).toBe(0);
		expect(launch.stderr).not.toContain("Unknown option");
		expect(launch.stdout).toContain("Usage:");
	}, 30_000);
});

describe("roam import", () => {
	// All three command lines import the dump and reach pi with `-h`: the import
	// runs, the profile flag never reaches pi, and `import` is recognized both
	// before and after `--as`.
	const orders = [
		["import", "DUMP", "-h"],
		["--as", "work", "import", "DUMP", "-h"],
		["import", "DUMP", "--as", "work", "-h"],
	] as const;

	for (const order of orders) {
		it(`runs \`roam ${order.join(" ")}\``, async () => {
			const { root, cwd } = createHub("work");
			const dump = writeDump(root);
			const launch = await runRoam(
				root,
				cwd,
				order.map((arg) => (arg === "DUMP" ? dump : arg)),
			);

			expect(launch.code).toBe(0);
			expect(launch.stderr).toContain("Imported session");
			expect(launch.stderr).not.toContain("Unknown option");
			expect(launch.stdout).toContain("Usage:");
		}, 30_000);
	}
});
