/**
 * Tests for roam's system-prompt wrapper
 * (plus/src/coding-agent/core/system-prompt.ts): the default preamble names
 * roam, while a caller-supplied customPrompt, a forced prompt, and the
 * tools/rules/docs sections stay exactly as upstream builds them.
 */

import { describe, expect, it } from "vitest";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	buildSystemPromptState,
} from "../../src/coding-agent/core/system-prompt.ts";

const options = {
	cwd: "/tmp/project",
	selectedTools: ["read", "bash"],
	toolSnippets: { read: "read a file", bash: "run a command" },
};

describe("buildSystemPromptSections", () => {
	it("names roam in the default preamble instead of pi", () => {
		const sections = buildSystemPromptSections(options);
		expect(sections.preamble).toContain("Roam");
		expect(sections.preamble).not.toContain("running inside pi");
	});

	it("keeps upstream's tool, rules, and docs sections", () => {
		const sections = buildSystemPromptSections(options);
		expect(sections.tools).toContain("- read: read a file");
		expect(sections.tools).toContain("Additional tools may be available.");
		expect(sections.rules).toContain("Be concise in your responses");
		expect(sections.docs).toContain("Pi documentation");
		expect(sections.cwd).toBe("<cwd>\n/tmp/project\n</cwd>");
	});

	it("replays a customPrompt verbatim", () => {
		const sections = buildSystemPromptSections({ ...options, customPrompt: "You are a test harness." });
		expect(sections.preamble).toBe("You are a test harness.");
	});

	it("keeps a customPrompt that repeats upstream's default text verbatim", () => {
		const sections = buildSystemPromptSections({
			...options,
			customPrompt:
				"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
		});
		expect(sections.preamble).toBe(
			"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
		);
	});
});

describe("buildSystemPromptState", () => {
	it("carries the roam preamble in the structured sections", () => {
		const state = buildSystemPromptState(options);
		expect(state.content).toBe("");
		expect(state.sections?.preamble).toContain("Roam");
	});

	it("keeps a forced prompt opaque and untouched", () => {
		const state = buildSystemPromptState({ ...options, forceSystemPrompt: "Forced prompt." });
		expect(state.content).toBe("Forced prompt.");
		expect(state.sections).toBeUndefined();
	});
});

describe("buildSystemPrompt", () => {
	it("renders the prompt with roam's preamble", () => {
		const prompt = buildSystemPrompt(options);
		expect(prompt).toContain("Roam");
		expect(prompt).not.toContain("running inside pi");
	});
});
