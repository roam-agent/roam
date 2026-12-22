/**
 * Regression: a manual compact() issued while a compaction is already in
 * flight must JOIN the running compaction, not queue behind it.
 *
 * Production bug (roam-desktop session 01a138f0, 2026-10-14): the
 * context-guard fired its mid-run threshold compaction (#1, a 70s summary);
 * a second manual compact() — a /compact typed during the compaction, which
 * the TUI executes immediately because the /compact intercept runs before the
 * queue-during-compaction check — serialized behind #1 and started the
 * instant #1 landed. It aborted the freshly-resumed run (the resume custom
 * message never persisted) and then failed with "Compaction failed: Nothing
 * to compact (session too small)", because #1 had just shrunk the session.
 *
 * The plus AgentSession.compact override now hands later callers the
 * in-flight promise (see the override's comment in
 * src/coding-agent/core/agent-session.ts).
 *
 * That alone recurred (sessions 01a1399d + 01a138f0 on roam@0.2.12): the
 * second compact() landed ~10ms after the first one — just past the join
 * window. The override therefore also (a) pre-flights upstream's "nothing to
 * compact" failures before its abort() so such a call cannot kill a running
 * task, and (b) resumes the interrupted run even when the compaction fails —
 * compact() aborted it before knowing the compaction would not happen.
 *
 * It recurred once more on an IDLE session (roam-desktop session 01a247ec,
 * 2026-12-05): the context-guard re-fired on the just-shrunk branch, the
 * wrapper's liveness flags read idle (the resume dispatch is deferred across
 * the settle boundary), and the call took upstream's manual path, which
 * emitted compaction_start and then "Compaction failed: Nothing to compact
 * (session too small)" right after a successful compaction. The pre-flight is
 * now unconditional and the resume signal is cleared by the resumed run's
 * agent_start.
 */
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../coding-agent/src/core/auth-storage.ts";
import type { ExtensionRunner } from "../../../coding-agent/src/core/extensions/index.ts";
import { convertToLlm } from "../../../coding-agent/src/core/messages.ts";
import { SessionManager } from "../../../coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../../../coding-agent/src/core/settings-manager.ts";
import type { InlineExtension, ResourceLoader } from "../../../coding-agent/src/index.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../../../coding-agent/test/model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../../coding-agent/test/utilities.ts";
import { AgentSession, type AgentSessionEvent } from "../../src/coding-agent/core/agent-session.ts";
import { COMPACTION_RESUME_CUSTOM_TYPE } from "../../src/compaction/resume.ts";

const RESUME_TEXT = "task finished after compaction";

/** A faux response that hangs until the request is aborted, mirroring the
 *  mid-run production run that was still streaming when #1 fired. */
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

/** A faux response that stays streaming for delayMs — the resumed run to be
 *  (or not be) interrupted by a later compact(). */
const slowResume =
	(delayMs: number): FauxResponseStep =>
	async () => {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		return fauxAssistantMessage(RESUME_TEXT);
	};

async function createPlusHarness(options: {
	extension: InlineExtension;
	responses: FauxResponseStep[];
	keepRecentTokens?: number;
}) {
	const fauxProvider = registerFauxProvider();
	fauxProvider.setResponses(options.responses);
	const model = fauxProvider.getModel();

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.inMemory({
		compaction: { keepRecentTokens: options.keepRecentTokens ?? 1 },
	});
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

/**
 * session_before_compact that holds the compaction open (like the production
 * 70s summary) so a second compact() can arrive while #1 is in flight.
 */
const holdExtension =
	(holdMs: number): InlineExtension =>
	(pi) => {
		pi.on("session_before_compact", async (event) => {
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

function compactionEnds(events: readonly AgentSessionEvent[]) {
	return events.filter((event) => event.type === "compaction_end");
}

describe("concurrent manual compaction", () => {
	it("joins an in-flight compaction instead of running a second one (idle session)", async () => {
		const { session, events, cleanup } = await createPlusHarness({
			extension: holdExtension(300),
			responses: [fauxAssistantMessage("unused")],
		});
		try {
			const first = session.compact();
			await waitFor(() => events.some((event) => event.type === "compaction_start"), "compaction_start");
			// A second request arrives while the compaction is still summarizing —
			// the /compact-during-compaction shape.
			const second = session.compact("focus instructions from the second caller");

			const [firstResult, secondResult] = await Promise.all([first, second]);
			expect(secondResult).toBe(firstResult);

			const starts = events.filter((event) => event.type === "compaction_start");
			expect(starts.length).toBe(1);
			const ends = compactionEnds(events);
			expect(ends.length).toBe(1);
			const end = ends[0];
			if (end?.type === "compaction_end") {
				expect(end.errorMessage).toBeUndefined();
				expect(end.result?.summary).toBe("summary from extension");
			}
		} finally {
			cleanup();
		}
	});

	it("a second compact() during a mid-run compaction must not strand the resumed run", async () => {
		const { session, sessionManager, faux, events, cleanup } = await createPlusHarness({
			extension: holdExtension(300),
			responses: [hangingUntilAbort, fauxAssistantMessage(RESUME_TEXT)],
		});
		try {
			const promptPromise = session.prompt("do the task");
			await waitFor(() => session.isStreaming && faux.getPendingResponseCount() < 2, "the run to start");

			// #1: the context-guard pattern — manual compact() mid-run.
			const first = session.compact();
			await waitFor(() => events.some((event) => event.type === "compaction_start"), "compaction_start #1");
			// #2: a /compact issued while #1 is still summarizing. Pre-fix this
			// serialized behind #1 and, once it landed, aborted the resume run
			// and failed with "Nothing to compact (session too small)".
			const second = session.compact();

			const firstResult = await first;
			expect(await second).toBe(firstResult);

			await promptPromise;
			await session.waitForIdle();

			const ends = compactionEnds(events);
			expect(ends.length).toBe(1);
			const end = ends[0];
			if (end?.type === "compaction_end") {
				expect(end.errorMessage).toBeUndefined();
				expect(end.result?.summary).toBe("summary from extension");
			}

			// The resume custom message survived (pre-fix: never persisted —
			// #2's abort killed the run before the message landed).
			const entries = sessionManager.getEntries();
			const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
			assert.notEqual(compactionIndex, -1, "compaction entry exists");
			const resumeEntry = entries.find(
				(entry) => entry.type === "custom_message" && entry.customType === COMPACTION_RESUME_CUSTOM_TYPE,
			);
			assert.ok(resumeEntry, "resume custom message entry exists");
			assert.ok(entries.indexOf(resumeEntry) > compactionIndex, "resume entry lands after the compaction entry");

			// And the resumed task actually finished, with no abort stub after it.
			const assistantAfter = entries.slice(compactionIndex).filter((entry) => {
				if (entry.type !== "message" || entry.message.role !== "assistant") return false;
				const message = entry.message as { stopReason?: string; content: unknown };
				if (message.stopReason === "aborted") return true;
				const content = message.content;
				return Array.isArray(content) && content.some((part) => part.type === "text" && part.text === RESUME_TEXT);
			});
			expect(
				assistantAfter.filter(
					(entry) => (entry as { message?: { stopReason?: string } }).message?.stopReason === "aborted",
				).length,
			).toBe(0);
			expect(assistantAfter.length).toBeGreaterThan(0);
		} finally {
			cleanup();
		}
	});

	it("a compact() with nothing to compact must not abort the resumed run", async () => {
		const { session, sessionManager, events, cleanup } = await createPlusHarness({
			extension: holdExtension(0),
			responses: [hangingUntilAbort, slowResume(500)],
		});
		try {
			const promptPromise = session.prompt("do the task");
			await waitFor(() => session.isStreaming, "the run to start");

			// #1 lands and resumes the task. The recurrence (sessions 01a1399d /
			// 01a138f0, roam@0.2.12): a second compact() arrives right after
			// the join window closes — the session was just shrunk, so upstream
			// compact() would abort the fresh run and then throw "Nothing to
			// compact (session too small)", stranding the task.
			await session.compact();
			await waitFor(() => session.isStreaming, "the resumed run to start");

			await expect(session.compact()).rejects.toThrow(/Nothing to compact|Already compacted/);

			// The resumed run was never touched: still streaming when #2 rejected.
			expect(session.isStreaming).toBe(true);

			await promptPromise;
			await session.waitForIdle();

			// Exactly one compaction ran end to end (#2 short-circuited before
			// emitting anything), and the resumed task finished uninterrupted.
			expect(events.filter((event) => event.type === "compaction_start").length).toBe(1);
			expect(compactionEnds(events).length).toBe(1);

			const entries = sessionManager.getEntries();
			const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
			assert.notEqual(compactionIndex, -1, "compaction entry exists");
			const resumed = entries
				.slice(compactionIndex)
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						JSON.stringify(entry.message.content).includes(RESUME_TEXT),
				);
			assert.ok(resumed, "resumed run completed with the final answer");
			const abortedAfter = entries.slice(compactionIndex).filter((entry) => {
				if (entry.type !== "message" || entry.message.role !== "assistant") return false;
				const message = entry.message as { stopReason?: string };
				return message.stopReason === "aborted";
			});
			expect(abortedAfter.length).toBe(0);
		} finally {
			cleanup();
		}
	});

	it("an idle compact() with nothing to compact emits no compaction events", async () => {
		// The reported regression (roam-desktop session 01a247ec, 2026-12-05): a
		// compaction request arriving right after a successful one lands finds
		// nothing to summarize — the retained tail fits keepRecentTokens, so the
		// cut keeps all of it — and took upstream's manual path, which emitted
		// compaction_start and then "Compaction failed: Nothing to compact
		// (session too small)": a failure banner rendered right after a
		// successful "Compacted 90.2k -> ~59.3k" compaction. Same pre-flight
		// as the run-protection case, now also taken by idle calls.
		const { session, events, cleanup } = await createPlusHarness({
			extension: () => {},
			responses: [fauxAssistantMessage("unused")],
			keepRecentTokens: 20_000,
		});
		try {
			await expect(session.compact()).rejects.toThrow(/Nothing to compact|Already compacted/);

			// Pre-fix: a compaction_start/compaction_end pair carrying the error,
			// which the desktop renders as a failure notice. Post-fix: nothing.
			expect(events.filter((event) => event.type === "compaction_start").length).toBe(0);
			expect(compactionEnds(events).length).toBe(0);
		} finally {
			cleanup();
		}
	});

	it("a threshold compaction requested from a message_end is not doubled by upstream's turn-boundary check", async () => {
		// Production bug (session 01a296d5): context-guard's mid-run ctx.compact()
		// raced upstream's turn-boundary _compactBeforeNextAssistantResponse; both
		// summarized, so two compactions landed 36s apart (tokensBefore 98032 then
		// 48169). PI_AUTOCOMPACT_PCT_OVERRIDE=1 puts the threshold at 1% of the
		// effective window (~1110 tokens) so the 40KB tool result crosses it.
		vi.stubEnv("PI_AUTOCOMPACT_PCT_OVERRIDE", "1");
		const extension: InlineExtension = (pi) => {
			let fired = false;
			pi.on("message_end", (event, ctx) => {
				if (fired || event.message.role !== "toolResult") return;
				fired = true;
				ctx.compact({ onError: () => {} });
			});
			pi.on("session_before_compact", async (event) => ({
				compaction: {
					summary: "summary from extension",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			}));
		};
		const { session, sessionManager, events, cleanup } = await createPlusHarness({
			extension,
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: "head -c 40000 /dev/zero | tr '\\0' 'x'" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("answer after compaction"),
				fauxAssistantMessage(RESUME_TEXT),
			],
		});
		try {
			await session.prompt("do the task");
			await session.waitForIdle();

			expect(compactionEnds(events).length).toBe(1);
			const compactions = sessionManager.getEntries().filter((entry) => entry.type === "compaction");
			expect(compactions.length).toBe(1);
		} finally {
			cleanup();
			vi.unstubAllEnvs();
		}
	});

	it("the per-run compaction check does not re-fire on the aborted stub after a compaction", async () => {
		// The resumed run's _prepareRun checks the last assistant message before
		// prompting; after a compaction the only assistant past the boundary is
		// the aborted stub, whose usage is zero (or, for a retained message, the
		// pre-compaction anchor). No new work exists, so no compaction may start.
		const { session, sessionManager, events, cleanup } = await createPlusHarness({
			extension: holdExtension(0),
			responses: [fauxAssistantMessage("unused")],
		});
		try {
			await session.compact();
			const startsAfterCompact = events.filter((event) => event.type === "compaction_start").length;
			const stub = {
				...fauxAssistantMessage("partial work", { stopReason: "aborted" }),
				timestamp: Date.now(),
			};
			sessionManager.appendMessage(stub);

			const checkCompaction = (
				session as unknown as {
					_checkCompaction(message: AgentMessage, skipAbortedCheck: boolean): Promise<void>;
				}
			)._checkCompaction.bind(session);
			await checkCompaction(stub, false);
			await session.waitForIdle();

			expect(events.filter((event) => event.type === "compaction_start").length).toBe(startsAfterCompact);
			expect(sessionManager.getEntries().filter((entry) => entry.type === "compaction").length).toBe(1);
			// A compaction request in the same state is refused outright.
			await expect(session.compact()).rejects.toThrow(/Already compacted|Nothing to compact/);
		} finally {
			cleanup();
		}
	});

	it("a compaction that fails after aborting the run still resumes the task", async () => {
		// Cancellation via session_before_compact: upstream aborts the run
		// first, then the compaction throws "Compaction cancelled". Pre-fix the
		// resume only fired on success, so the interrupted task never returned.
		const { session, sessionManager, cleanup } = await createPlusHarness({
			extension: (pi) => {
				pi.on("session_before_compact", async () => ({ cancel: true }));
			},
			responses: [hangingUntilAbort, fauxAssistantMessage(RESUME_TEXT)],
		});
		try {
			const promptPromise = session.prompt("do the task");
			await waitFor(() => session.isStreaming, "the run to start");

			await expect(session.compact()).rejects.toThrow("Compaction cancelled");

			await promptPromise;
			await waitFor(
				() => JSON.stringify(sessionManager.getEntries()).includes(RESUME_TEXT),
				"the resumed run's final answer",
			);
			await session.waitForIdle();

			// The silent resume message landed and the task finished.
			const resumeEntry = sessionManager
				.getEntries()
				.some((entry) => entry.type === "custom_message" && entry.customType === COMPACTION_RESUME_CUSTOM_TYPE);
			assert.ok(resumeEntry, "resume custom message entry exists after a failed compaction");
		} finally {
			cleanup();
		}
	});
});
