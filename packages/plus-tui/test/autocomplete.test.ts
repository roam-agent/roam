// Tests for the extended CombinedAutocompleteProvider: `/name` tokens anywhere in the line complete slash
// commands; forced (Tab) completion still completes single-segment paths; applyCompletion distinguishes the two.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { CombinedAutocompleteProvider } from "../src/autocomplete.ts";

// @-mention suggestions need fd; without it the provider returns none, so those tests skip.
function resolveFdPath(): string | null {
	const command = process.platform === "win32" ? "where" : "which";
	const result = spawnSync(command, ["fd"], { encoding: "utf-8" });
	if (result.status !== 0 || !result.stdout) {
		return null;
	}

	const firstLine = result.stdout.split(/\r?\n/).find(Boolean);
	return firstLine ? firstLine.trim() : null;
}

const fdPath = resolveFdPath();

function makeProvider(commands: { name: string; description?: string }[]): CombinedAutocompleteProvider {
	const dir = mkdtempSync(join(tmpdir(), "plus-tui-ac-"));
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "usr-file.txt"), "");
	return new CombinedAutocompleteProvider(commands as never, dir);
}

// Command names are bare (no leading "/"), matching how coding-agent builds them.
const SIGNAL = new AbortController().signal;

const COMMANDS = [
	{ name: "review", description: "review changes" },
	{ name: "add-dir", description: "add a directory" },
];

describe("mid-text slash completion", () => {
	test("completes a `/name` token after other text", async () => {
		const provider = makeProvider(COMMANDS);
		const result = await provider.getSuggestions(["please run /rev"], 0, 15, { signal: SIGNAL });
		assert.ok(result);
		assert.equal(result.prefix, "/rev");
		assert.deepEqual(
			result.items.map((i) => i.value),
			["review"],
		);
	});

	test("a path-like token still completes as files, not commands", async () => {
		const provider = makeProvider(COMMANDS);
		const result = await provider.getSuggestions(["open /usr/lo"], 0, 12, { signal: SIGNAL });
		assert.ok(result);
		assert.equal(result.prefix, "/usr/lo");
		assert.ok(!result.items.some((i) => i.value === "review" || i.value === "add-dir"));
	});

	test("forced completion of a real path still returns files, not commands", async () => {
		const provider = makeProvider(COMMANDS);
		const result = await provider.getSuggestions(["/usr/lo"], 0, 7, { signal: SIGNAL, force: true });
		assert.ok(result);
		assert.ok(!result.items.some((i) => i.value === "review" || i.value === "add-dir"));
	});

	test("applyCompletion replaces the token inline for both lone and mid-text commands", async () => {
		const provider = makeProvider(COMMANDS);
		const mid = await provider.getSuggestions(["please run /rev"], 0, 15, { signal: SIGNAL });
		assert.ok(mid);
		const midApplied = provider.applyCompletion(["please run /rev"], 0, 15, mid.items[0], mid.prefix);
		assert.equal(midApplied.lines[0], "please run /review ");

		const lone = await provider.getSuggestions(["/rev"], 0, 4, { signal: SIGNAL });
		assert.ok(lone);
		const loneApplied = provider.applyCompletion(["/rev"], 0, 4, lone.items[0], lone.prefix);
		assert.equal(loneApplied.lines[0], "/review ");
	});

	test("shouldTriggerFileCompletion declines a slash token but allows paths", () => {
		const provider = makeProvider(COMMANDS);
		assert.equal(provider.shouldTriggerFileCompletion?.(["please run /rev"], 0, 15), false);
		assert.equal(provider.shouldTriggerFileCompletion?.(["please run /usr/lo"], 0, 16), true);
	});
});

describe("home directory completion", () => {
	// A bare "~" is a directory, not a fuzzy query: it lists home and narrows within it.
	test("@~ lists the home directory and @~<name> narrows within it", async (t) => {
		if (!fdPath) {
			t.skip("fd is not installed");
			return;
		}

		// Pick a visible top-level home entry so the narrowing check has a concrete target.
		const homeEntry = readdirSync(homedir()).find((name) => !name.startsWith("."));
		if (!homeEntry) {
			t.skip("home directory has no visible entries");
			return;
		}

		const provider = new CombinedAutocompleteProvider([], mkdtempSync(join(tmpdir(), "plus-tui-home-")), fdPath);

		const all = await provider.getSuggestions(["@~"], 0, 2, { signal: SIGNAL });
		assert.ok(all, "a bare tilde returns home suggestions");
		assert.equal(all.prefix, "@~");
		assert.ok(all.items.length > 0, "home listing is not empty");
		assert.ok(
			all.items.every((item) => item.value.startsWith("@~/")),
			`every suggestion is home-relative: ${all.items.map((item) => item.value).join(", ")}`,
		);

		const applied = provider.applyCompletion(["@~"], 0, 2, all.items[0], all.prefix);
		const suffix = all.items[0].label.endsWith("/") ? "" : " ";
		assert.equal(applied.lines[0], `${all.items[0].value}${suffix}`);

		const narrowed = await provider.getSuggestions([`@~${homeEntry}`], 0, homeEntry.length + 2, {
			signal: SIGNAL,
		});
		assert.ok(narrowed, `"@~${homeEntry}" returns suggestions`);
		assert.equal(narrowed.prefix, `@~${homeEntry}`);
		assert.ok(
			narrowed.items.some((item) => item.value === `@~/${homeEntry}` || item.value === `@~/${homeEntry}/`),
			`narrowed suggestions include ${homeEntry}: ${narrowed.items.map((item) => item.value).join(", ")}`,
		);
	});
});

describe("absolute root completion", () => {
	// An absolute mention is the filesystem root, not a fuzzy query over the whole tree:
	// "@/" lists root's own entries and "@/<name>" narrows within it.
	test("@/ lists the filesystem root and @/<name> narrows within it", async (t) => {
		if (!fdPath) {
			t.skip("fd is not installed");
			return;
		}

		const rootEntry = readdirSync("/", { withFileTypes: true })
			.map((entry) => entry.name)
			.filter((name) => !name.startsWith("."))
			.sort()[0];
		if (!rootEntry) {
			t.skip("filesystem root has no visible entries");
			return;
		}

		const provider = new CombinedAutocompleteProvider([], mkdtempSync(join(tmpdir(), "plus-tui-root-")), fdPath);

		const all = await provider.getSuggestions(["@/"], 0, 2, { signal: SIGNAL });
		assert.ok(all, "a bare @/ returns root suggestions");
		assert.equal(all.prefix, "@/");
		assert.ok(all.items.length > 0, "root listing is not empty");
		assert.ok(
			all.items.every((item) => item.value.startsWith("@/")),
			`every suggestion is absolute: ${all.items.map((item) => item.value).join(", ")}`,
		);
		// Only root's own children: a recursive walk from / adds /usr/..., /opt/... entries.
		assert.ok(
			all.items.every((item) => (item.description ?? "").split("/").filter(Boolean).length === 1),
			`every suggestion is a direct child of the root: ${all.items.map((item) => item.description).join(", ")}`,
		);

		const narrowed = await provider.getSuggestions([`@/${rootEntry}`], 0, rootEntry.length + 2, { signal: SIGNAL });
		assert.ok(narrowed, `"@/${rootEntry}" returns suggestions`);
		assert.equal(narrowed.prefix, `@/${rootEntry}`);
		assert.ok(
			narrowed.items.some((item) => item.value === `@/${rootEntry}` || item.value === `@/${rootEntry}/`),
			`narrowed suggestions include ${rootEntry}: ${narrowed.items.map((item) => item.value).join(", ")}`,
		);
	});
});
