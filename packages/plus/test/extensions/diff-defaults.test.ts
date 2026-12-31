/**
 * Tests for making `diff` the default way to show code diffs: the prompt
 * rules, the per-turn prompt section for diff requests, and the turn_end
 * redirect that catches hand-written diff output without a diff call.
 */

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ExtensionAPI } from "../../../coding-agent/src/core/extensions/types.ts";
import { registerDiff } from "../../src/extensions/diff/index.ts";
import {
	DIFF_GUIDELINES,
	DIFF_REDIRECT_PROMPT,
	DIFF_SECTION_NAME,
	DIFF_SNIPPET,
} from "../../src/extensions/diff/prompt.ts";
import { containsDiffOutput, isDiffRequestPrompt, wantsRawPatch } from "../../src/extensions/diff/triggers.ts";

interface BoundaryReply {
	entries: Array<{ type: string; customType?: string; content?: string; display?: boolean }>;
	continue?: boolean;
}

type Handler = (event: Record<string, unknown>) => unknown;

function captureHooks(): Record<string, Handler> {
	const handlers: Record<string, Handler> = {};
	const pi = {
		registerTool: () => {},
		on: (event: string, handler: Handler) => {
			handlers[event] = handler;
		},
	};
	registerDiff(pi as unknown as ExtensionAPI);
	return handlers;
}

function startRun(handlers: Record<string, Handler>, prompt: string): Record<string, string> {
	const sections: Record<string, string> = {};
	handlers.before_agent_start?.({ messageType: "user", prompt, systemPromptOptions: { sections } });
	return sections;
}

function endWithText(
	handlers: Record<string, Handler>,
	text: string,
	outcome = "completed",
): BoundaryReply | undefined {
	return handlers.turn_end?.({
		outcome,
		entries: [],
		message: { role: "assistant", content: [{ type: "text", text }] },
	}) as BoundaryReply | undefined;
}

const FENCE_REPLY = "Here are the changes:\n```diff\n-old = compute(\n+new = compute(fast=True\n```\nDone.";

describe("diff default triggers", () => {
	it("detects prompts asking to see diffs in English and Chinese", () => {
		assert.ok(isDiffRequestPrompt("Show me the diff of the notebook changes"));
		assert.ok(isDiffRequestPrompt("Can you show code diffs for these files?"));
		assert.ok(isDiffRequestPrompt("what changed in task_audit_v5?"));
		assert.ok(isDiffRequestPrompt("please present the diffs before deploying"));
		assert.ok(isDiffRequestPrompt("展示一下代码差异"));
		assert.ok(!isDiffRequestPrompt("Deploy the bundle to prod"));
		assert.ok(!isDiffRequestPrompt("Can you fix this bug?"));
	});

	it("detects raw-patch asks and diff output", () => {
		assert.ok(wantsRawPatch("Give me a patch file I can feed to git apply"));
		assert.ok(!wantsRawPatch("Show me the diff"));
		assert.ok(containsDiffOutput(FENCE_REPLY));
		assert.ok(containsDiffOutput("~~~diff\n-x\n+y\n~~~"));
		assert.ok(!containsDiffOutput("```python\nx = -1\n```"));
		assert.ok(!containsDiffOutput("```diff\n--- a/f\n+++ b/f\n```"));
	});

	it("detects unfenced unified-diff hunks regardless of prompt or reply language", () => {
		assert.ok(
			containsDiffOutput(
				"変更点は次の通りです：\n--- a/app.py\n+++ b/app.py\n@@ -10,4 +10,5 @@\n def run():\n-    old()\n+    new(fast=True)\n",
			),
		);
		assert.ok(containsDiffOutput("Voici les changements :\n@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n"));
		// Quoted hunks inside non-diff code fences and markdown bullet lists are not diffs.
		assert.ok(!containsDiffOutput("Example syntax:\n```text\n@@ -1,2 +1,2 @@\n ctx\n-a\n+b\n```\nDone."));
		assert.ok(!containsDiffOutput("@@ -1,1 +1,1 @@\n\n- first bullet\n- second bullet\n"));
		assert.ok(!containsDiffOutput("Regular notes:\n- item one\n- item two\n"));
	});

	it("teaches the default-diff rule in promptGuidelines and keeps the snippet prefix-free", () => {
		assert.match(DIFF_GUIDELINES[0], /Use the diff tool by default/);
		assert.ok(!DIFF_SNIPPET.startsWith("- diff"));
	});

	it("injects a dedicated prompt section only on diff-request turns", () => {
		const handlers = captureHooks();
		const diffSections = startRun(handlers, "Please show code diffs of what you changed");
		assert.match(diffSections[DIFF_SECTION_NAME] ?? "", /The user asked to see diffs/);

		const plainSections = startRun(handlers, "Run validation now");
		assert.equal(plainSections[DIFF_SECTION_NAME], undefined);
	});

	it("redirects hand-written diff output into a hidden diff-tool turn", () => {
		const handlers = captureHooks();
		startRun(handlers, "差分を見せて");
		const result = endWithText(handlers, "@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n");
		assert.equal(result?.continue, true);
		const last = result?.entries.at(-1);
		assert.equal(last?.type, "custom_message");
		assert.equal(last?.customType, "diff:use-tool");
		assert.equal(last?.display, false);
		assert.equal(last?.content, DIFF_REDIRECT_PROMPT);

		// Cap redirects so a stubborn model cannot loop forever.
		assert.equal(endWithText(handlers, FENCE_REPLY)?.continue, true);
		assert.equal(endWithText(handlers, FENCE_REPLY), undefined);
	});

	it("does not redirect after a diff call, for raw-patch asks, or on unfinished turns", () => {
		const calledHandlers = captureHooks();
		startRun(calledHandlers, "Show the diff");
		calledHandlers.tool_execution_start?.({ toolName: "diff" });
		assert.equal(endWithText(calledHandlers, FENCE_REPLY), undefined);

		const rawHandlers = captureHooks();
		startRun(rawHandlers, "Show the diff, give me a patch file for git apply");
		assert.equal(endWithText(rawHandlers, FENCE_REPLY), undefined);

		const abortedHandlers = captureHooks();
		startRun(abortedHandlers, "Show the diff");
		assert.equal(endWithText(abortedHandlers, FENCE_REPLY, "aborted"), undefined);
	});
});
