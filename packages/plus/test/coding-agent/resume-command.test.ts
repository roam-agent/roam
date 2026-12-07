/**
 * Tests for the resume-command shadow in src/coding-agent/core/config.ts
 * `usesDefaultAgentDir`.
 *
 * Contract: a hub profile agent dir answers true, so the printed
 * `To resume this session:` command and the terminal's OSC 7577 command carry
 * only `--session` (transcripts are shared storage, not profile isolated).
 * A plain `--agent-dir` keeps upstream's false and still names the directory,
 * because resuming there must land on the same config.
 *
 * Run: node_modules/vitest/dist/cli.js --run test/coding-agent/resume-command.test.ts (from packages/plus)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let fakeHome: string;
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:os")>();
	return { ...original, homedir: () => fakeHome };
});

import { getAgentDir } from "../../../coding-agent/src/config.ts";
import { usesDefaultAgentDir } from "../../src/coding-agent/core/config.ts";

const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";
const ENV_HUB_PI_DIR = "PI_HUB_PI_DIR";
const MANAGED_ENV = [ENV_AGENT_DIR, ENV_HUB_PI_DIR, "ROAM_BASE_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] as const;

let savedEnv: Record<string, string | undefined>;
let roots: string[] = [];

interface Workspace {
	/** The plain install's agent dir: `~/.pi/agent`. */
	readonly baseDir: string;
	/** A hub profile dir: `~/.pi/pi-hub/profiles/<name>`. */
	readonly profileDir: string;
	/** An agent dir the user named with `--agent-dir`, outside the hub tree. */
	readonly customDir: string;
}

function createWorkspace(): Workspace {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-resume-command-"));
	roots.push(root);
	fakeHome = path.join(root, "home");
	const piDir = path.join(root, "pi");
	const workspace: Workspace = {
		baseDir: path.join(fakeHome, ".pi", "agent"),
		profileDir: path.join(piDir, "pi-hub", "profiles", "qwen"),
		customDir: path.join(root, "custom-agent"),
	};
	for (const dir of [workspace.baseDir, workspace.profileDir, workspace.customDir])
		fs.mkdirSync(dir, { recursive: true });
	process.env[ENV_HUB_PI_DIR] = piDir;
	return workspace;
}

beforeEach(() => {
	savedEnv = {};
	for (const name of MANAGED_ENV) {
		savedEnv[name] = process.env[name];
		delete process.env[name];
	}
	roots = [];
	fakeHome = path.join(os.tmpdir(), "roam-resume-command-unset-home");
});

afterEach(() => {
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe("usesDefaultAgentDir", () => {
	it("answers true for the default agent dir", () => {
		const workspace = createWorkspace();

		expect(usesDefaultAgentDir()).toBe(true);
		expect(getAgentDir()).toBe(workspace.baseDir);
	});

	it("answers true for a hub profile dir, so the resume command omits --agent-dir", () => {
		const workspace = createWorkspace();
		process.env[ENV_AGENT_DIR] = workspace.profileDir;

		expect(usesDefaultAgentDir()).toBe(true);
	});

	it("answers false for an agent dir the user named outside the hub tree", () => {
		const workspace = createWorkspace();
		process.env[ENV_AGENT_DIR] = workspace.customDir;

		expect(usesDefaultAgentDir()).toBe(false);
	});
});
