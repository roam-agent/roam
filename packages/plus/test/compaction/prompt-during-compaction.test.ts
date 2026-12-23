/**
 * Regression: a prompt submitted while a compaction is in flight must be
 * queued and delivered once the compaction settles, not rejected.
 *
 * Production bug (roam-desktop session 01a2a0ca, 2026-12-23): the user sent a
 * prompt while the context-guard's mid-run auto-compaction was summarizing.
 * Upstream prompt() throws "Cannot submit a prompt while compaction is in
 * progress" before any queueing for that window; the TUI keeps its own
 * compaction queue (interactive-mode.ts), but SDK hosts (roam-desktop, RPC)
 * have none and the desktop's 30 s retry window was shorter than the observed
 * compactions (33-62 s), so the message was dropped with a send-failed toast.
 *
 * The plus AgentSession.prompt override now parks such prompts and
 * re-dispatches them in order after the compaction: queued into the resumed
 * run after a mid-run compaction, or as the starting prompt on an idle
 * session.
 */
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	registerFauxProvider,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../../coding-agent/src/core/auth-storage.ts";
import type { ExtensionRunner } from "../../../coding-agent/src/core/extensions/index.ts";
import { convertToLlm } from "../../../coding-agent/src/core/messages.ts";
import { SessionManager } from "../../../coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../../../coding-agent/src/core/settings-manager.ts";
import type { InlineExtension, ResourceLoader } from "../../../coding-agent/src/index.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../../../coding-agent/test/model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../../coding-agent/test/utilities.ts";
import {
	AgentSession,
	type AgentSessionEvent,
	type PromptDisposition,
} from "../../src/coding-agent/core/agent-session.ts";
import { COMPACTION_RESUME_CUSTOM_TYPE } from "../../src/compaction/resume.ts";

const RESUME_TEXT = "task finished after compaction";

/** A faux response that hangs until the request is aborted, mirroring the
 *  mid-run production run that was still streaming when compaction fired. */
const hangingUntilAbort: FauxResponseStep = async (_context, options) => {
	await new Promise<void>((resolve) => {
		const signal = options?.signal;
		if (signal?.aborted) {
			resolve();
			return;
		}
		signal?.addEventListener("abort", () => resolve(), { once: true });
		setTimeout(resolve, 15_000);
	});
	return fauxAssistantMessage("partial work", { stopReason: "aborted" });
};

/** session_before_compact that holds the compaction open so a prompt can
 *  arrive while it is in flight (the production summary took 33-62 s). */
const holdExtension =
	(holdMs: number, onBeforeCompact?: () => void): InlineExtension =>
	(pi) => {
		pi.on("session_before_compact", async (event) => {
			onBeforeCompact?.();
			await new Promise((resolve) => setTimeout(resolve, holdMs));
			return {
				compaction: {
					summary: "summary from extension",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		});
	};

async function createPlusHarness(options: { extension: InlineExtension; responses: FauxResponseStep[] }) {
	const fauxProvider = registerFauxProvider();
	fauxProvider.setResponses(options.responses);
	const model = fauxProvider.getModel();

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: fauxProvider.api,
		models: fauxProvider.models.map((registeredModel) => ({
			id: registeredModel.id,
			name: registeredModel.name,
			api: registeredModel.api,
			reasoning: registeredModel.reasoning,
			input: registeredModel.input,
			inputLimits: registeredModel.inputLimits,
			cost: registeredModel.cost,
			contextWindow: registeredModel.contextWindow,
			maxTokens: registeredModel.maxTokens,
			baseUrl: registeredModel.baseUrl,
		})),
	});

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const agent = new Agent({
		getApiKey: () => "faux-key",
		streamFn: streamSimple,
		initialState: { model, systemPrompt: "", tools: [] },
		convertToLlm,
		transformContext: async (messages: AgentMessage[]) => messages,
	});
	const extensionsResult = await createTestExtensionsResult([options.extension], process.cwd());
	const resourceLoader: ResourceLoader = createTestResourceLoader({ extensionsResult });

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: process.cwd(),
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
		extensionRunnerRef,
	});

	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => {
		events.push(event);
	});

	// Seed enough history that prepareCompaction finds material.
	const now = Date.now();
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "earlier request" }],
		timestamp: now - 1000,
	});
	sessionManager.appendMessage({
		...fauxAssistantMessage("earlier answer"),
		timestamp: now - 500,
	});
	session.agent.state.messages = sessionManager.buildSessionContext().messages;

	return { session, sessionManager, faux: fauxProvider, events, cleanup: () => fauxProvider.unregister() };
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${description}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function userMessageTextsAfterCompaction(sessionManager: SessionManager): string[] {
	const entries = sessionManager.getEntries();
	const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
	assert.notEqual(compactionIndex, -1, "compaction entry exists");
	return entries.slice(compactionIndex + 1).flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const content = entry.message.content;
		if (typeof content === "string") return [content];
		if (!Array.isArray(content)) return [];
		return content.filter((part) => part.type === "text").map((part) => part.text);
	});
}

describe("prompt during compaction", () => {
	it("queues a prompt submitted during an idle compaction and starts it afterwards", async () => {
		const { session, sessionManager, events, cleanup } = await createPlusHarness({
			extension: holdExtension(250),
			responses: [fauxAssistantMessage("answer to queued prompt")],
		});
		try {
			const compaction = session.compact();
			await waitFor(
				() => events.some((event) => event.type === "compaction_end") || session.isCompacting,
				"compaction_start",
			);

			const dispositions: PromptDisposition[] = [];
			let settled = false;
			const promptPromise = session
				.prompt("queued during idle compaction", {
					preflightResult: (disposition) => dispositions.push(disposition),
				})
				.then(() => {
					settled = true;
				});

			// Pre-fix this rejected immediately with "Cannot submit a prompt
			// while compaction is in progress". Post-fix it waits for compaction.
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(settled).toBe(false);

			await compaction;
			await promptPromise;
			await session.waitForIdle();

			expect(dispositions).toEqual(["started"]);
			const texts = userMessageTextsAfterCompaction(sessionManager);
			expect(texts).toContain("queued during idle compaction");
			assert.ok(
				JSON.stringify(sessionManager.getEntries()).includes("answer to queued prompt"),
				"the queued prompt's run completed",
			);
		} finally {
			cleanup();
		}
	});

	it("queues a prompt submitted during a mid-run compaction into the resumed run", async () => {
		const { session, sessionManager, faux, events, cleanup } = await createPlusHarness({
			extension: holdExtension(250),
			responses: [
				hangingUntilAbort,
				fauxAssistantMessage(RESUME_TEXT),
				fauxAssistantMessage("answer to queued follow-up"),
			],
		});
		try {
			const promptPromise = session.prompt("do the task");
			await waitFor(() => session.isStreaming, "the run to start");

			const compaction = session.compact();
			await waitFor(() => session.isCompacting, "compaction to start");

			// No streamingBehavior: the user thought the session was busy
			// compacting, not streaming. Pre-fix this threw during compaction;
			// re-dispatching without a behavior would then fail because the
			// resumed run is streaming.
			const dispositions: PromptDisposition[] = [];
			const queuedPrompt = session.prompt("queued during mid-run compaction", {
				preflightResult: (disposition) => dispositions.push(disposition),
			});

			await compaction;
			await queuedPrompt;
			await promptPromise;
			await session.waitForIdle();

			expect(dispositions).toEqual(["queued"]);
			expect(faux.state.callCount).toBeGreaterThanOrEqual(3);
			expect(events.filter((event) => event.type === "compaction_end").length).toBe(1);

			const entries = sessionManager.getEntries();
			const resumeEntry = entries.find(
				(entry) => entry.type === "custom_message" && entry.customType === COMPACTION_RESUME_CUSTOM_TYPE,
			);
			assert.ok(resumeEntry, "resume custom message entry exists");

			// Both the resumed task and the queued prompt completed, in order.
			const texts = userMessageTextsAfterCompaction(sessionManager);
			expect(texts).toContain("queued during mid-run compaction");
			const serialized = JSON.stringify(entries);
			expect(serialized).toContain(RESUME_TEXT);
			expect(serialized).toContain("answer to queued follow-up");
		} finally {
			cleanup();
		}
	});

	it("delivers multiple prompts queued during a compaction in submission order", async () => {
		const { session, sessionManager, events, cleanup } = await createPlusHarness({
			extension: holdExtension(200),
			responses: [fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")],
		});
		try {
			const compaction = session.compact();
			await waitFor(() => session.isCompacting, "compaction to start");

			const dispositions: PromptDisposition[][] = [[], []];
			const first = session.prompt("first queued", {
				preflightResult: (disposition) => dispositions[0]?.push(disposition),
			});
			const second = session.prompt("second queued", {
				preflightResult: (disposition) => dispositions[1]?.push(disposition),
			});

			await compaction;
			await Promise.all([first, second]);
			await session.waitForIdle();

			const texts = userMessageTextsAfterCompaction(sessionManager);
			const firstIndex = texts.indexOf("first queued");
			const secondIndex = texts.indexOf("second queued");
			expect(firstIndex).toBeGreaterThanOrEqual(0);
			expect(secondIndex).toBeGreaterThan(firstIndex);
			expect(dispositions).toEqual([["started"], ["queued"]]);
			const serialized = JSON.stringify(sessionManager.getEntries());
			expect(serialized).toContain("first answer");
			expect(serialized).toContain("second answer");
			expect(events.filter((event) => event.type === "compaction_end").length).toBe(1);
		} finally {
			cleanup();
		}
	});

	it("executes an extension command immediately during a compaction", async () => {
		let ran = false;
		const { session, events, cleanup } = await createPlusHarness({
			extension: (pi) => {
				pi.on("session_before_compact", async (event) => {
					await new Promise((resolve) => setTimeout(resolve, 250));
					return {
						compaction: {
							summary: "summary from extension",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					};
				});
				pi.registerCommand("ping", {
					description: "test command",
					handler: async () => {
						ran = true;
					},
				});
			},
			responses: [fauxAssistantMessage("unused")],
		});
		try {
			const compaction = session.compact();
			await waitFor(() => session.isCompacting, "compaction to start");

			await session.prompt("/ping");
			expect(ran).toBe(true);
			expect(events.some((event) => event.type === "compaction_end")).toBe(false);

			await compaction;
			await session.waitForIdle();
		} finally {
			cleanup();
		}
	});
});
