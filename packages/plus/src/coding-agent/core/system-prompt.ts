/**
 * Wrapper for packages/coding-agent/src/core/system-prompt.ts.
 *
 * Pass-through except the default preamble, which names roam instead of pi. The
 * preamble is the only part of the prompt that tells the model which product it
 * runs in, and upstream's text ("running inside pi, a coding agent harness") is
 * what a roam session then repeats when a user asks who it is: on 2026-12-18 a
 * roam session introduced itself to a WeChat contact as "running in Pi". Every
 * other surface already says roam (CLI banner, app name, provider User-Agent).
 *
 * A caller-supplied `customPrompt` still replaces the preamble verbatim, and
 * `forceSystemPrompt` still replaces the whole prompt: only the built-in default
 * preamble is ours. The tools, rules, docs, and context sections stay upstream's.
 */
export * from "../../../../coding-agent/src/core/system-prompt.ts";

import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
	type BuildSystemPromptOptions,
	type SystemPromptSections,
	buildSystemPromptSections as upstreamBuildSystemPromptSections,
	buildSystemPromptState as upstreamBuildSystemPromptState,
} from "../../../../coding-agent/src/core/system-prompt.ts";

/**
 * Replaces upstream's default preamble. Upstream emits that default exactly when no
 * `customPrompt` is set, the condition below copies: a reworded upstream preamble
 * cannot silently restore the pi identity.
 */
const ROAM_PREAMBLE =
	"You are Roam, a coding agent running inside the roam harness — the `roam` CLI and the Roam desktop app. Help users inspect files, run commands, and modify code. When asked who or what you are, say you are Roam.";

/** Upstream's sections, with roam naming itself in the default preamble. */
export function buildSystemPromptSections(input: BuildSystemPromptOptions): SystemPromptSections {
	const sections = upstreamBuildSystemPromptSections(input);
	if (!input.customPrompt) sections.preamble = ROAM_PREAMBLE;
	return sections;
}

/** Upstream's prompt state; a forced prompt stays opaque and untouched. */
export function buildSystemPromptState(input: BuildSystemPromptOptions): {
	content: string;
	sections?: SystemPromptSections;
} {
	if (input.forceSystemPrompt !== undefined) return upstreamBuildSystemPromptState(input);
	return { content: "", sections: buildSystemPromptSections(input) };
}

/** Build the system prompt text, rendered exactly as the transcript's system message replays it. */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
	return getSystemMessageText({ role: "system", ...buildSystemPromptState(input), timestamp: 0 });
}
