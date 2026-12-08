/**
 * Tests for the shared session store (src/coding-agent/core/profile-settings.ts
 * `getSessionsRootDir`, src/coding-agent/core/config.ts `getSessionsDir`, and the
 * routed `SessionManager` statics in src/coding-agent/core/session-manager.ts).
 *
 * Contract: transcripts live under the base agent dir (`~/.pi/agent/sessions`) in
 * upstream's `--<cwd>--` partition layout, never under a hub profile dir and never
 * behind a symlink. An explicit `--session-dir` / `PI_CODING_AGENT_SESSION_DIR`
 * wins outright and keeps its own layout. A plain (non-profile) run is unchanged.
 *
 * Run: node_modules/vitest/dist/cli.js --run test/coding-agent/sessions-root.test.ts (from packages/plus)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let fakeHome: string;
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:os")>();
	return { ...original, homedir: () => fakeHome };
});

import { getAgentDir } from "../../../coding-agent/src/config.ts";
import { getSessionsDir } from "../../src/coding-agent/core/config.ts";
import { getSessionsAgentDir, getSessionsRootDir } from "../../src/coding-agent/core/profile-settings.ts";
import { getDefaultSessionDir, SessionManager } from "../../src/coding-agent/core/session-manager.ts";

const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";
const ENV_SESSION_DIR = "PI_CODING_AGENT_SESSION_DIR";
const ENV_BASE_AGENT_DIR = "ROAM_BASE_AGENT_DIR";
const ENV_HUB_PI_DIR = "PI_HUB_PI_DIR";
const MANAGED_ENV = [ENV_AGENT_DIR, ENV_SESSION_DIR, ENV_BASE_AGENT_DIR, ENV_HUB_PI_DIR, "PI_HUB_DIR"] as const;

interface Workspace {
	/** Temp root (also the fake home's parent). */
	readonly root: string;
	/** The plain install's agent dir: `~/.pi/agent`. */
	readonly baseDir: string;
	/** A hub profile dir: `~/.pi/pi-hub/profiles/<name>`. */
	readonly profileDir: string;
	/** A second profile dir (the same base, another identity). */
	readonly otherProfileDir: string;
	readonly cwd: string;
}

let savedEnv: Record<string, string | undefined>;
let roots: string[] = [];

function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as Message;
}

/** Upstream's partition name for a cwd (the encoding `getDefaultSessionDir` uses). */
function partitionName(cwd: string): string {
	return `--${path
		.resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
}

function createWorkspace(): Workspace {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-sessions-root-"));
	roots.push(root);
	fakeHome = path.join(root, "home");
	const piDir = path.join(root, "pi"); // hub's state dir: profiles live under it
	const workspace: Workspace = {
		root,
		baseDir: path.join(piDir, "agent"),
		profileDir: path.join(piDir, "pi-hub", "profiles", "qwen"),
		otherProfileDir: path.join(piDir, "pi-hub", "profiles", "work"),
		cwd: path.join(root, "project"),
	};
	fs.mkdirSync(workspace.baseDir, { recursive: true });
	fs.mkdirSync(workspace.profileDir, { recursive: true });
	fs.mkdirSync(workspace.otherProfileDir, { recursive: true });
	fs.mkdirSync(workspace.cwd, { recursive: true });
	fs.mkdirSync(fakeHome, { recursive: true });
	return workspace;
}

/** Enter the hub launch shape: the process runs with a profile as its agent dir. */
function pinProfile(workspace: Workspace, profileDir: string = workspace.profileDir): void {
	process.env[ENV_HUB_PI_DIR] = path.dirname(path.dirname(path.dirname(profileDir)));
	process.env[ENV_AGENT_DIR] = profileDir;
}

function sharedPartition(workspace: Workspace, cwd: string): string {
	return path.join(workspace.baseDir, "sessions", partitionName(cwd));
}

beforeEach(() => {
	savedEnv = {};
	for (const name of MANAGED_ENV) {
		savedEnv[name] = process.env[name];
		delete process.env[name];
	}
	roots = [];
	fakeHome = path.join(os.tmpdir(), "roam-sessions-root-unset-home");
});

afterEach(() => {
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe("sessions root resolution", () => {
	it("leaves a plain run on its own agent dir", () => {
		const workspace = createWorkspace();
		process.env[ENV_AGENT_DIR] = workspace.baseDir;

		expect(getSessionsAgentDir()).toBe(workspace.baseDir);
		expect(getSessionsRootDir()).toBe(path.join(workspace.baseDir, "sessions"));
		// The overlay's config shadow answers with the same path upstream would.
		expect(getSessionsDir()).toBe(path.join(getAgentDir(), "sessions"));
	});

	it("points a hub profile at the base agent dir", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);

		expect(getSessionsAgentDir()).toBe(workspace.baseDir);
		expect(getSessionsRootDir()).toBe(path.join(workspace.baseDir, "sessions"));
	});

	it("honours the base dir marker the CLI exports", () => {
		const workspace = createWorkspace();
		const markerBase = path.join(workspace.root, "elsewhere", "agent");
		process.env[ENV_BASE_AGENT_DIR] = markerBase;
		pinProfile(workspace);

		expect(getSessionsRootDir()).toBe(path.join(markerBase, "sessions"));
	});

	it("ignores a base dir marker that names a profile", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		// A launch that records the profile itself as the base would hand every
		// session to `<profile>/sessions`, i.e. a store per profile.
		process.env[ENV_BASE_AGENT_DIR] = workspace.profileDir;

		expect(getSessionsRootDir()).toBe(path.join(workspace.baseDir, "sessions"));

		// ...and it is not a base for an isolated host either: that host keeps
		// its own store instead of inheriting the profile's.
		const hostDir = path.join(workspace.root, "host-agent");
		process.env[ENV_AGENT_DIR] = hostDir;

		expect(getSessionsRootDir()).toBe(path.join(hostDir, "sessions"));
	});

	it("lets an explicit session dir win over the profile and the base dir", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		process.env[ENV_SESSION_DIR] = path.join("~", "chosen-sessions");

		expect(getSessionsRootDir()).toBe(path.join(fakeHome, "chosen-sessions"));
	});
});

/**
 * The desktop host's shape: no profile env at all, one app process, one agent dir
 * per tab. Profiles are materialized where the hub puts them by default, so the
 * path alone identifies them (`PI_HUB_PI_DIR` unset).
 */
interface HostWorkspace {
	readonly baseDir: string;
	readonly profileDir: string;
	readonly otherProfileDir: string;
	readonly cwd: string;
}

function createHostWorkspace(): HostWorkspace {
	const workspace = createWorkspace();
	const piDir = path.join(fakeHome, ".pi");
	const profileDir = path.join(piDir, "pi-hub", "profiles", "qwen");
	const otherProfileDir = path.join(piDir, "pi-hub", "profiles", "work");
	for (const dir of [profileDir, otherProfileDir]) fs.mkdirSync(dir, { recursive: true });
	return { baseDir: path.join(piDir, "agent"), profileDir, otherProfileDir, cwd: workspace.cwd };
}

function hostSharedPartition(workspace: HostWorkspace, cwd: string): string {
	return path.join(workspace.baseDir, "sessions", partitionName(cwd));
}

describe("a host that serves one profile per call", () => {
	it("derives the store from the agent dir the call names", () => {
		const workspace = createHostWorkspace();

		// plus-api hands this answer to `create`; the desktop host passes its tab's
		// agent dir this way. No environment names the profile.
		const defaultDir = getDefaultSessionDir(workspace.cwd, workspace.profileDir);
		expect(defaultDir).toBe(hostSharedPartition(workspace, workspace.cwd));

		const manager = SessionManager.create(workspace.cwd, defaultDir, { interactive: false });
		expect(manager.getSessionDir()).toBe(hostSharedPartition(workspace, workspace.cwd));
		// The routed directory is the tab's default, not a `--session-dir`.
		expect(manager.usesDefaultSessionDir()).toBe(true);

		manager.appendMessage(userMessage("hello"));
		expect(path.dirname(manager.getSessionFile()!)).toBe(hostSharedPartition(workspace, workspace.cwd));
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
	});

	it("keeps the transcripts of two profiles in the one store", () => {
		const workspace = createHostWorkspace();

		const first = SessionManager.create(workspace.cwd, getDefaultSessionDir(workspace.cwd, workspace.profileDir), {
			interactive: false,
		});
		first.appendMessage(userMessage("from qwen"));
		const second = SessionManager.create(
			workspace.cwd,
			getDefaultSessionDir(workspace.cwd, workspace.otherProfileDir),
			{ interactive: false },
		);
		second.appendMessage(userMessage("from work"));

		expect(second.getSessionDir()).toBe(hostSharedPartition(workspace, workspace.cwd));
		expect(second.getSessionFile()).not.toBe(first.getSessionFile());
		// Each tab sees the other's transcript: one store, one `list`.
		expect(SessionManager.findById(workspace.cwd, first.getSessionId())).toBe(first.getSessionFile());
		expect(SessionManager.findById(workspace.cwd, second.getSessionId())).toBe(second.getSessionFile());
		for (const profileDir of [workspace.profileDir, workspace.otherProfileDir]) {
			expect(fs.existsSync(path.join(profileDir, "sessions"))).toBe(false);
		}
	});

	it("opens a remembered transcript from the store", () => {
		const workspace = createHostWorkspace();
		const created = SessionManager.create(workspace.cwd, getDefaultSessionDir(workspace.cwd, workspace.profileDir), {
			interactive: false,
		});
		created.appendMessage(userMessage("hello"));
		const sessionFile = created.getSessionFile()!;

		// A tab restored from its remembered path: the directory is the file's own.
		const reopened = SessionManager.open(sessionFile);
		expect(reopened.getSessionDir()).toBe(hostSharedPartition(workspace, workspace.cwd));
		expect(reopened.usesDefaultSessionDir()).toBe(true);

		// A transcript an earlier build left inside the profile is still opened
		// where it lies; nothing creates a profile-side store for it.
		const orphan = path.join(workspace.profileDir, "sessions", partitionName(workspace.cwd));
		fs.mkdirSync(orphan, { recursive: true });
		const orphanFile = path.join(orphan, path.basename(sessionFile));
		fs.copyFileSync(sessionFile, orphanFile);
		fs.rmSync(sessionFile);
		expect(SessionManager.open(orphanFile).getSessionFile()).toBe(orphanFile);
	});

	it("deletes the transcript a remembered profile-side path names", () => {
		const workspace = createHostWorkspace();
		const manager = SessionManager.create(workspace.cwd, getDefaultSessionDir(workspace.cwd, workspace.profileDir), {
			interactive: false,
		});
		manager.appendMessage(userMessage("hello"));
		const sessionFile = manager.getSessionFile()!;
		const stale = path.join(
			workspace.profileDir,
			"sessions",
			partitionName(workspace.cwd),
			path.basename(sessionFile),
		);

		// The sidebar row was remembered under the old profile-side layout; delete
		// has to reach the store copy the file was adopted into.
		expect(SessionManager.deleteSession(stale)).toBe(true);
		expect(fs.existsSync(sessionFile)).toBe(false);
	});
});

describe("session storage under a hub profile", () => {
	it("writes a new transcript to the shared partition, not the profile dir", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);

		const manager = SessionManager.create(workspace.cwd, undefined, { interactive: false });
		expect(manager.getSessionDir()).toBe(sharedPartition(workspace, workspace.cwd));

		manager.appendMessage(userMessage("hello"));

		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();
		expect(path.dirname(sessionFile!)).toBe(sharedPartition(workspace, workspace.cwd));
		expect(fs.existsSync(sessionFile!)).toBe(true);
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
	});

	it("maps a profile-side default directory onto the shared partition", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		// Written out rather than asked of `getDefaultSessionDir`: a caller outside
		// this overlay (an older build, upstream code inside the module) still
		// derives the profile-side path, and the static has to absorb it.
		const profileSide = path.join(workspace.profileDir, "sessions", partitionName(workspace.cwd));

		const manager = SessionManager.create(workspace.cwd, profileSide, { interactive: false });

		expect(manager.getSessionDir()).toBe(sharedPartition(workspace, workspace.cwd));
		// A directory that is only the routed default must not be reported back to
		// the user as a custom one (`/resume` hints echo `--session-dir`).
		expect((manager as unknown as { customSessionDir?: string }).customSessionDir).toBeUndefined();
	});

	it("gives a host the shared partition and creates no profile-side leaf", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);

		// plus-api and `/cd` compute the default through this export, so the
		// profile-side path must never reach the disk, not even as an empty leaf.
		expect(getDefaultSessionDir(workspace.cwd)).toBe(sharedPartition(workspace, workspace.cwd));
		expect(getDefaultSessionDir(workspace.cwd, workspace.profileDir)).toBe(sharedPartition(workspace, workspace.cwd));
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
		expect(fs.existsSync(sharedPartition(workspace, workspace.cwd))).toBe(true);
	});

	it("keeps the store a host names outside the profile", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		const chosen = path.join(workspace.root, "my-transcripts");

		// The agentDir argument is the host's own isolation, not the profile tree:
		// upstream's layout under it is what the host asked for.
		expect(getDefaultSessionDir(workspace.cwd, chosen)).toBe(
			path.join(chosen, "sessions", partitionName(workspace.cwd)),
		);
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
	});

	it("leaves a directory outside the profile's sessions tree alone", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		const chosen = path.join(workspace.root, "my-transcripts");

		const manager = SessionManager.create(workspace.cwd, chosen, { interactive: false });
		manager.appendMessage(userMessage("hello"));

		expect(manager.getSessionDir()).toBe(chosen);
		expect(fs.existsSync(path.join(chosen, path.basename(manager.getSessionFile()!)))).toBe(true);
	});

	it("lists and finds the shared transcript from the profile", async () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		const manager = SessionManager.create(workspace.cwd, undefined, { interactive: false });
		manager.appendMessage(userMessage("hello"));
		const sessionFile = manager.getSessionFile()!;

		await expect(SessionManager.list(workspace.cwd)).resolves.toEqual(
			expect.arrayContaining([expect.objectContaining({ path: sessionFile })]),
		);
		expect(SessionManager.findById(workspace.cwd, manager.getSessionId())).toBe(sessionFile);
		// A caller naming a session directory names it as upstream does - the flat
		// store of `--session-dir` - so the profile-side one is redirected to its
		// shared twin. The no-argument form needs no patch here: it reads
		// getSessionsDir(), which the loader resolves to ./config.ts (asserted in
		// the resolution block above, since a source-import test cannot install the
		// redirect inside the upstream module).
		await expect(
			SessionManager.listAll(path.join(workspace.profileDir, "sessions", partitionName(workspace.cwd))),
		).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ path: sessionFile })]));
	});

	it("shows one session to every profile of the install", () => {
		const workspace = createWorkspace();
		pinProfile(workspace, workspace.profileDir);
		const first = SessionManager.create(workspace.cwd, undefined, { interactive: false });
		first.appendMessage(userMessage("hello"));
		const sessionFile = first.getSessionFile()!;

		// Another profile in the same install, same working directory.
		pinProfile(workspace, workspace.otherProfileDir);
		const reopened = SessionManager.open(sessionFile);
		expect(reopened.getSessionId()).toBe(first.getSessionId());
		expect(reopened.getSessionDir()).toBe(sharedPartition(workspace, workspace.cwd));
		expect(fs.existsSync(path.join(workspace.otherProfileDir, "sessions"))).toBe(false);

		const continued = SessionManager.continueRecent(workspace.cwd);
		expect(continued.getSessionFile()).toBe(sessionFile);
		expect(SessionManager.findById(workspace.cwd, first.getSessionId())).toBe(sessionFile);
	});

	it("routes an open that was given no directory", () => {
		const workspace = createWorkspace();
		pinProfile(workspace, workspace.profileDir);
		const first = SessionManager.create(workspace.cwd, undefined, { interactive: false });
		first.appendMessage(userMessage("hello"));
		const sessionFile = first.getSessionFile()!;

		// A caller that only knows the transcript path still gets the shared store
		// as the manager's directory: upstream derives it from the header cwd.
		expect(SessionManager.open(sessionFile).getSessionDir()).toBe(sharedPartition(workspace, workspace.cwd));

		// And a stale profile-side path (an un-migrated layout) resolves to where
		// the transcript now lives instead of recreating the profile copy.
		const stale = path.join(
			workspace.profileDir,
			"sessions",
			partitionName(workspace.cwd),
			path.basename(sessionFile),
		);
		fs.mkdirSync(path.dirname(stale), { recursive: true });
		fs.copyFileSync(sessionFile, stale);
		const recovered = SessionManager.open(stale);
		expect(recovered.getSessionId()).toBe(first.getSessionId());
		expect(recovered.getSessionFile()).toBe(sessionFile);
	});

	it("uses an explicit session directory verbatim, without partitions", () => {
		const workspace = createWorkspace();
		const chosen = path.join(workspace.root, "flat-store");
		pinProfile(workspace);
		process.env[ENV_SESSION_DIR] = chosen;

		// This is what the CLI does with `--session-dir` / the variable: it resolves
		// the directory itself and hands it to every factory. The redirect leaves it
		// alone - the user chose both the store and its flat layout.
		const manager = SessionManager.create(workspace.cwd, chosen, { interactive: false });
		manager.appendMessage(userMessage("hello"));

		expect(manager.getSessionDir()).toBe(chosen);
		expect(fs.existsSync(path.join(chosen, path.basename(manager.getSessionFile()!)))).toBe(true);
		expect(fs.existsSync(path.join(workspace.baseDir, "sessions"))).toBe(false);
	});

	it("redirects a profile-side directory into the store the variable names", () => {
		// A caller that ignores `PI_CODING_AGENT_SESSION_DIR` and derives a directory
		// from the profile's agent dir still lands in the store the user named, since
		// that is what the redirect points at.
		const workspace = createWorkspace();
		const chosen = path.join(workspace.root, "flat-store");
		pinProfile(workspace);
		process.env[ENV_SESSION_DIR] = chosen;
		const profileSide = path.join(workspace.profileDir, "sessions", partitionName(workspace.cwd));

		const manager = SessionManager.create(workspace.cwd, profileSide, { interactive: false });

		expect(manager.getSessionDir()).toBe(path.join(chosen, partitionName(workspace.cwd)));
	});

	it("does not create a partition for a session that never writes", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		const quiet = path.join(workspace.root, "quiet-project");
		fs.mkdirSync(quiet, { recursive: true });

		SessionManager.create(quiet, undefined, { interactive: false });

		expect(fs.existsSync(path.join(workspace.baseDir, "sessions"))).toBe(false);
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
	});

	it("routes a fork's new transcript to the shared store", () => {
		const workspace = createWorkspace();
		pinProfile(workspace);
		const source = SessionManager.create(workspace.cwd, undefined, { interactive: false });
		source.appendMessage(userMessage("hello"));

		const forked = SessionManager.forkFrom(source.getSessionFile()!, workspace.cwd, undefined, {
			interactive: false,
		});

		expect(forked.getSessionDir()).toBe(sharedPartition(workspace, workspace.cwd));
		// The routed directory is the default one, not a `--session-dir` the resume
		// hint has to carry.
		expect(forked.usesDefaultSessionDir()).toBe(true);
		forked.appendMessage(userMessage("fork"));
		expect(path.dirname(forked.getSessionFile()!)).toBe(sharedPartition(workspace, workspace.cwd));
		expect(fs.existsSync(path.join(workspace.profileDir, "sessions"))).toBe(false);
	});
});
