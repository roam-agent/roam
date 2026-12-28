/**
 * Tests for plus/src/coding-agent/ui/banner.ts — the ROAM welcome banner tiers,
 * path truncation, extension naming, the render cache, and the pre-extension
 * startup header.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, it, vi } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../../../coding-agent/src/config.ts";
import type { Theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
import { ENV_BASE_AGENT_DIR } from "../../../plus/src/coding-agent/core/profile-settings.ts";
import type { BannerInfo } from "../../src/coding-agent/ui/banner.ts";
import {
	BannerComponent,
	createStartupHeader,
	discoverExtensions,
	discoverSkills,
	extensionDisplayName,
	PLUS_VERSION,
	truncatePath,
} from "../../src/coding-agent/ui/banner.ts";

/** Identity-passing theme: render output stays plain text for easy assertions. */
const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	getColorMode: () => "truecolor",
} as unknown as Theme;

function info(overrides: Partial<BannerInfo> = {}): BannerInfo {
	return {
		model: () => "test-model",
		cwd: "~/dev/project",
		resumed: undefined,
		title: () => undefined,
		...overrides,
	};
}

function plainLines(component: BannerComponent, width: number): string[] {
	return component.render(width, fakeTheme).map((l) => stripTerminalSequences(l));
}

describe("condensed tier (default startup)", () => {
	it("renders all five ROAM logo rows plus the identity column", () => {
		const lines = plainLines(new BannerComponent(info()), 80);
		const logoRows = lines.filter(
			(l) => l.includes("____") || l.includes("|  _") || l.includes("| |") || l.includes("|_|"),
		);
		assert.equal(logoRows.length, 5);
		assert.ok(logoRows[0]!.includes("____"), "top ASCII row present");
		assert.ok(logoRows[1]!.includes("|  _ \\"), "left pipe present");
		assert.ok(logoRows[4]!.includes("\\___/"), "bottom ASCII row present");
		assert.ok(lines.some((l) => l.includes(`roam agent v${PLUS_VERSION}`)));
		assert.ok(lines.some((l) => l.includes("test-model")));
		assert.ok(lines.some((l) => l.includes("~/dev/project")));
	});

	it("brands the roam release train, not pi's", () => {
		assert.match(PLUS_VERSION, /^\d+\.\d+\.\d+$/);
		assert.notEqual(PLUS_VERSION, VERSION);
	});

	it("includes the resumed identity line only when resuming", () => {
		const fresh = plainLines(new BannerComponent(info()), 80);
		assert.ok(!fresh.some((l) => l.includes("resumed")));

		const resumed = plainLines(new BannerComponent(info({ resumed: "85d19568", title: () => "my session" })), 80);
		assert.ok(resumed.some((l) => l.includes("resumed 85d19568 · my session")));
	});

	it("never overflows the viewport width", () => {
		for (const width of [40, 60, 80, 120]) {
			for (const line of plainLines(new BannerComponent(info({ resumed: "85d19568" })), width)) {
				assert.ok(visibleWidth(line) <= width, `overflow at ${width}: ${JSON.stringify(line)}`);
			}
		}
	});

	it("degrades to the borderless plain stack when too narrow for logo + column", () => {
		const lines = plainLines(new BannerComponent(info()), 20);
		assert.ok(!lines.some((l) => l.includes("____")), "no ASCII logo at 20 cols");
		assert.ok(lines.some((l) => l.includes("roam agent")));
	});
});

describe("wide tier (full banner, >=76 cols)", () => {
	it("renders the two-column box with the wordmark in the top border", () => {
		const lines = plainLines(
			new BannerComponent(info({ full: true, extensions: ["ext-a"], skills: ["skill-x"] })),
			100,
		);
		assert.ok(lines[0]!.startsWith("╭─── roam agent"), "titled top border");
		assert.ok(
			lines.some((l) => l.startsWith("╰")),
			"bottom border",
		);
		assert.ok(lines.some((l) => l.includes("Welcome back!")));
		assert.ok(
			lines.some((l) => l.includes("test-model")),
			"identity stack present",
		);
		assert.ok(
			lines.some((l) => l.includes("Extensions")),
			"feeds in right panel",
		);
		assert.ok(lines.some((l) => l.includes("ext-a")));
		assert.ok(lines.some((l) => l.includes("Skills")));
		assert.ok(lines.some((l) => l.includes("skill-x")));
		// A vertical divider separates the two panels on content rows.
		assert.ok(
			lines.some((l) => (l.match(/│/g) ?? []).length === 3),
			"divider present",
		);
		// The ROAM mark renders whole (all five rows present).
		const logoRows = lines.filter(
			(l) => l.includes("____") || l.includes("|  _") || l.includes("| |") || l.includes("|_|"),
		);
		assert.equal(logoRows.length, 5);
		assert.ok(logoRows[0]!.includes("____   ___    _    __  __"), "top ASCII row present");
		assert.ok(logoRows[1]!.includes("|  _ \\ / _ \\  / \\  |  \\/  |"), "second ASCII row present");
		assert.ok(logoRows[4]!.includes("|_| \\_\\\\___/_/   \\_\\_|  |_|"), "bottom ASCII row present");
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 100, `overflow: ${JSON.stringify(line)}`);
		}
	});

	it("falls back to the boxed tier when the right panel would be too narrow", () => {
		// A long model name pins leftWidth at the 50 cap → rightWidth = 76-50-7 < 20.
		const lines = plainLines(new BannerComponent(info({ full: true, model: () => "m".repeat(60) })), 76);
		assert.ok(!lines[0]!.includes("roam agent"), "no wide wordmark border");
		assert.ok(lines[0]!.startsWith("╭"), "boxed border instead");
	});
});

describe("boxed tier (full banner)", () => {
	it("renders a rounded box with the ROAM mark and identity stack", () => {
		const lines = plainLines(new BannerComponent(info({ full: true })), 60);
		assert.ok(lines[0]!.startsWith("╭"), "top border");
		assert.ok(
			lines.some((l) => l.startsWith("╰")),
			"bottom border",
		);
		assert.ok(lines.some((l) => l.includes("____") && l.includes("roam agent")));
		assert.ok(lines.some((l) => l.includes("Welcome back!")));
	});

	it("lists discovered extensions and skills in the trailer", () => {
		const lines = plainLines(
			new BannerComponent(info({ full: true, extensions: ["ext-a", "ext-b"], skills: ["skill-x"] })),
			60,
		);
		const text = lines.join("\n");
		assert.ok(text.includes("Extensions"));
		assert.ok(text.includes("ext-a, ext-b"));
		assert.ok(text.includes("Skills"));
		assert.ok(text.includes("skill-x"));
	});

	it("packs long name lists with a +N more tail", () => {
		const names = Array.from({ length: 40 }, (_, i) => `ext-${i}`);
		const lines = plainLines(new BannerComponent(info({ full: true, extensions: names })), 60);
		assert.ok(lines.some((l) => l.includes("+") && l.includes("more")));
	});
});

describe("compact tier (narrow terminals)", () => {
	it("renders the centered single-column box below 40 cols", () => {
		const lines = plainLines(new BannerComponent(info({ full: true })), 30);
		assert.ok(lines[0]!.startsWith("╭"));
		assert.ok(lines.some((l) => l.includes("roam agent")));
	});

	it("degrades to the plain stack instead of crashing below the border scaffold", () => {
		for (const width of [1, 8, 14]) {
			const lines = plainLines(new BannerComponent(info({ full: true })), width);
			assert.ok(!lines.some((l) => l.includes("╭")), `no box chrome at ${width} cols`);
		}
	});
});

describe("truncatePath", () => {
	it("returns short paths unchanged", () => {
		assert.equal(truncatePath("~/a/b", 20), "~/a/b");
	});

	it("middle-truncates to <first>/…/<last>", () => {
		assert.equal(truncatePath("/home/user/dev/project", 12), "/…/project");
		assert.equal(truncatePath("~/dev/project", 12), "~/…/project");
	});

	it("drops trailing separators so the tail is the real segment", () => {
		assert.equal(truncatePath("/home/user/dev/project/", 12), "/…/project");
	});

	it("falls back to a truncated tail when even the ellipsis form is too wide", () => {
		const out = truncatePath("/a/verylongtailsegment", 8);
		assert.ok(out.startsWith("/…/"));
		assert.ok(visibleWidth(out) <= 8);
	});
});

describe("extensionDisplayName", () => {
	it("strips the package-manager prefix", () => {
		assert.equal(extensionDisplayName("npm:pi-web-access"), "pi-web-access");
	});

	it("walks past generic path segments", () => {
		assert.equal(extensionDisplayName("/x/better-claude-code-ui/extension/index.ts"), "better-claude-code-ui");
	});

	it("keeps the last meaningful segment of bare paths", () => {
		assert.equal(extensionDisplayName("/home/u/.pi/agent/extensions/my-ext.ts"), "my-ext");
	});
});

describe("render cache", () => {
	it("returns the cached lines while inputs are unchanged", () => {
		const component = new BannerComponent(info());
		const first = component.render(80, fakeTheme);
		const second = component.render(80, fakeTheme);
		assert.equal(first, second, "same array reference while the key is stable");
	});

	it("recomputes when a dynamic getter flips", () => {
		let model = "model-a";
		const component = new BannerComponent(info({ model: () => model }));
		const first = component.render(80, fakeTheme);
		model = "model-b";
		const second = component.render(80, fakeTheme);
		assert.notEqual(first, second);
		assert.ok(second.some((l) => l.includes("model-b")));
	});

	it("invalidate() drops the cache", () => {
		const component = new BannerComponent(info());
		const first = component.render(80, fakeTheme);
		component.invalidate();
		assert.notEqual(component.render(80, fakeTheme), first);
	});
});

describe("startup header (before extensions load)", () => {
	it("renders the roam banner with no pi startup header", () => {
		const lines = createStartupHeader()(undefined as never, fakeTheme)
			.render(100)
			.map((l) => stripTerminalSequences(l));

		assert.ok(lines.some((l) => l.includes(`roam agent v${PLUS_VERSION}`)));
		assert.ok(lines.some((l) => l.includes("|_|")));
		assert.ok(lines.some((l) => l.includes("Welcome back!")));
		// pi's own header is the whole point: none of its text may reach the screen.
		for (const pi of ["Welcome to pi", "Pi can explain", `pi v${VERSION}`]) {
			assert.ok(!lines.some((l) => l.includes(pi)), `startup banner must not show "${pi}"`);
		}
	});

	it("has no model line, which needs a session", () => {
		const header = createStartupHeader()(undefined as never, fakeTheme);
		assert.ok(
			!header
				.render(100)
				.map((l) => stripTerminalSequences(l))
				.some((l) => l.includes("test-model")),
		);
		header.invalidate();
		assert.ok(header.render(40).length > 0, "narrow terminals still get a banner");
	});
});

describe("discoverSkills", () => {
	/** Create `<segments>/SKILL.md` so the directory counts as a skill. */
	const writeSkill = (root: string, ...segments: string[]): void => {
		const dir = path.join(root, ...segments);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: skill\n---\n");
	};

	const stubAgentDir = (agentDir: string): void => {
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		// The developer machine exports a base dir; without clearing it the base
		// layer would leak real packages into the discovery roots.
		vi.stubEnv(ENV_BASE_AGENT_DIR, undefined);
	};

	it("lists user/project skills and only enabled-package skills", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-banner-skills-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeSkill(agentDir, "skills", "zz-agent-skill");
			writeSkill(projectDir, ".pi", "skills", "zz-project-skill");
			// Enabled npm package (declared in settings) and a stale one (on disk only).
			writeSkill(agentDir, "npm", "node_modules", "enabled-pkg", "skills", "zz-enabled-skill");
			writeSkill(agentDir, "npm", "node_modules", "stale-pkg", "skills", "zz-stale-skill");
			// Excluded via a `-` settings entry even though it is installed.
			writeSkill(agentDir, "npm", "node_modules", "gone-pkg", "skills", "zz-gone-skill");
			// Enabled git package, installed under <agentDir>/git/<host>/<path>.
			writeSkill(agentDir, "git", "github.com", "me", "repo", "skills", "zz-git-skill");
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({
					packages: ["npm:enabled-pkg", "-npm:gone-pkg", "https://github.com/me/repo"],
				}),
			);
			stubAgentDir(agentDir);
			const names = discoverSkills(projectDir);
			for (const expected of ["zz-agent-skill", "zz-project-skill", "zz-enabled-skill", "zz-git-skill"]) {
				assert.ok(names.includes(expected), `${expected} missing from ${names.join(", ")}`);
			}
			assert.ok(!names.includes("zz-stale-skill"), `stale package skill leaked: ${names.join(", ")}`);
			assert.ok(!names.includes("zz-gone-skill"), `excluded package skill leaked: ${names.join(", ")}`);
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("honors the object-form skills filter and autoload: false", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-banner-skills-"));
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		try {
			writeSkill(agentDir, "npm", "node_modules", "filtered-pkg", "skills", "zz-only-this");
			writeSkill(agentDir, "npm", "node_modules", "filtered-pkg", "skills", "zz-other-skill");
			writeSkill(agentDir, "npm", "node_modules", "quiet-pkg", "skills", "zz-quiet-skill");
			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({
					packages: [
						{ source: "npm:filtered-pkg", skills: ["zz-only-*"] },
						{ source: "npm:quiet-pkg", autoload: false },
					],
				}),
			);
			stubAgentDir(agentDir);
			const names = discoverSkills(projectDir);
			assert.ok(names.includes("zz-only-this"), `filtered skill missing from ${names.join(", ")}`);
			assert.ok(!names.includes("zz-other-skill"), `skill outside the filter leaked: ${names.join(", ")}`);
			assert.ok(!names.includes("zz-quiet-skill"), `autoload:false skill leaked: ${names.join(", ")}`);
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("finds packages declared in the base agent layer under a hub profile", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-banner-skills-"));
		const baseDir = path.join(root, "agent");
		const profileDir = path.join(root, "profiles", "qwen");
		const projectDir = path.join(root, "project");
		try {
			// Installed next to the base agent dir while the session runs on the profile.
			writeSkill(baseDir, "npm", "node_modules", "base-pkg", "skills", "zz-base-skill");
			fs.writeFileSync(path.join(baseDir, "settings.json"), JSON.stringify({ packages: ["npm:base-pkg"] }));
			stubAgentDir(profileDir);
			vi.stubEnv(ENV_BASE_AGENT_DIR, baseDir);
			const names = discoverSkills(projectDir);
			assert.ok(names.includes("zz-base-skill"), `base-layer skill missing from ${names.join(", ")}`);
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("discoverExtensions settings layers", () => {
	it("includes packages declared in the base agent layer, not only the profile layer", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "roam-banner-layers-"));
		const baseDir = path.join(root, "agent");
		const profileDir = path.join(root, "profiles", "qwen");
		const projectDir = path.join(root, "project");
		fs.mkdirSync(baseDir, { recursive: true });
		fs.mkdirSync(profileDir, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });
		fs.writeFileSync(path.join(baseDir, "settings.json"), JSON.stringify({ packages: ["npm:from-base"] }));
		fs.writeFileSync(path.join(profileDir, "settings.json"), JSON.stringify({ packages: ["npm:from-profile"] }));
		const saved = { agent: process.env[ENV_AGENT_DIR], base: process.env[ENV_BASE_AGENT_DIR] };
		process.env[ENV_AGENT_DIR] = profileDir;
		process.env[ENV_BASE_AGENT_DIR] = baseDir;
		try {
			const names = discoverExtensions(projectDir);
			assert.ok(names.includes("from-base"), `base-layer package missing from ${names.join(", ")}`);
			assert.ok(names.includes("from-profile"), `profile-layer package missing from ${names.join(", ")}`);
		} finally {
			for (const [name, value] of [
				[ENV_AGENT_DIR, saved.agent],
				[ENV_BASE_AGENT_DIR, saved.base],
			] as const) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
