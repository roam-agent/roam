/**
 * Tests for the mid-run compaction resume:
 * plus/src/compaction/resume.ts + the AgentSession.compact() override in
 * plus/src/coding-agent/core/agent-session.ts.
 *
 * Upstream's manual compact() aborts an in-flight run and never continues it.
 * The plus wrapper captures isStreaming before compacting and, when a run was
 * interrupted, re-engages the model via a silent custom message with
 * triggerTurn — whether the compaction lands or fails — and keeps a
 * "resume pending" signal up until that run actually starts (the dispatch
 * promise is not the run: upstream defers it across the settle boundary).
 * Before aborting, and before emitting any compaction event, it pre-flights
 * upstream's "nothing to compact" failures, so neither a doomed compaction
 * that would kill a running task nor an idle no-op renders a failure. These
 * tests drive the override with a minimal fake `this` and a mocked upstream
 * compact() — no live agent run is needed to verify the glue.
 */
import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession as UpstreamAgentSession } from "../../../coding-agent/src/core/agent-session.ts";
import type { CompactionResult } from "../../../coding-agent/src/core/compaction/compaction.ts";
import { AgentSession } from "../../src/coding-agent/core/agent-session.ts";
import {
	COMPACTION_RESUME_CUSTOM_TYPE,
	COMPACTION_RESUME_MESSAGE,
	resumeAfterMidRunCompact,
} from "../../src/compaction/resume.ts";

const COMPACTION_RESULT: CompactionResult = {
	summary: "summary",
	firstKeptEntryId: "entry-1",
	tokensBefore: 1000,
};

interface FakeSession {
	serializeCompaction: <T>(fn: () => Promise<T>) => Promise<T>;
	isStreaming: boolean;
	/** Cleared by the session's agent_start subscription, not by the dispatch. */
	compactionResumePending: boolean;
	/** The compaction that landed last; cleared with the resume-pending flag. */
	lastCompaction: CompactionResult | undefined;
	sendCustomMessage: ReturnType<typeof vi.fn>;
	/** The override's pre-abort "nothing to compact" check; stubbed per test. */
	findCompactionBlocker: () => string | undefined;
	/** Compaction-time tool-result clearing (see context/microcompact.ts). */
	applyCompactionTailMicroCompact: () => void;
}

function makeFakeSession(isStreaming: boolean): FakeSession {
	return {
		serializeCompaction: (fn) => fn(),
		isStreaming,
		compactionResumePending: false,
		lastCompaction: undefined,
		sendCustomMessage: vi.fn().mockResolvedValue(undefined),
		findCompactionBlocker: () => undefined,
		applyCompactionTailMicroCompact: () => {},
	};
}

function callCompact(fake: FakeSession, instructions?: string): Promise<CompactionResult> {
	const compact = AgentSession.prototype.compact as (
		this: unknown,
		customInstructions?: string,
	) => Promise<CompactionResult>;
	return compact.call(fake, instructions);
}

const consoleError = console.error;

afterEach(() => {
	vi.restoreAllMocks();
	console.error = consoleError;
});

describe("AgentSession.compact() mid-run resume", () => {
	it("resumes the interrupted run after a successful compaction", async () => {
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(true);

		const result = await callCompact(fake, "focus on the API");

		assert.equal(result, COMPACTION_RESULT);
		expect(compactSpy).toHaveBeenCalledWith("focus on the API");
		await vi.waitFor(() => expect(fake.sendCustomMessage).toHaveBeenCalledTimes(1));
		expect(fake.sendCustomMessage).toHaveBeenCalledWith(
			{
				customType: COMPACTION_RESUME_CUSTOM_TYPE,
				content: COMPACTION_RESUME_MESSAGE,
				display: false,
			},
			{ triggerTurn: true },
		);
	});

	it("keeps the resume pending until the resumed run starts, not until the dispatch settles", async () => {
		// Upstream's sendCustomMessage DEFERS a triggerTurn action across the
		// agent_settled boundary and resolves immediately, so the dispatch
		// promise is not the run. Clearing the flag there reported an idle
		// session while the resume was still owed, and a compact() arriving in
		// that window reached upstream's idle path (roam-desktop 01a247ec).
		vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(true);

		await callCompact(fake);
		await vi.waitFor(() => expect(fake.sendCustomMessage).toHaveBeenCalledTimes(1));
		await Promise.resolve();

		expect(fake.compactionResumePending).toBe(true);
	});

	it("reports a failed resume dispatch so the pending flag does not stick", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const fake = makeFakeSession(true);
		fake.sendCustomMessage = vi.fn().mockRejectedValue(new Error("no model selected"));

		assert.equal(await resumeAfterMidRunCompact(fake as unknown as AgentSession), false);
		expect(error).toHaveBeenCalled();
	});

	it("reports a successful resume dispatch", async () => {
		const fake = makeFakeSession(true);

		assert.equal(await resumeAfterMidRunCompact(fake as unknown as AgentSession), true);
	});

	it("does not resume when compact() is called while idle", async () => {
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);

		await callCompact(fake);

		expect(compactSpy).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.sendCustomMessage).not.toHaveBeenCalled();
	});

	it("resumes the interrupted run even when the compaction fails", async () => {
		// Upstream compact() aborts the run before it can fail, so a failed
		// compaction must still re-engage the task it killed.
		vi.spyOn(UpstreamAgentSession.prototype, "compact").mockRejectedValue(new Error("boom"));
		const fake = makeFakeSession(true);

		await assert.rejects(callCompact(fake), /boom/);
		await vi.waitFor(() => expect(fake.sendCustomMessage).toHaveBeenCalledTimes(1));
	});

	it("short-circuits a run-interrupting compact() that has nothing to compact", async () => {
		// The pre-flight: when a run is active and upstream compact() would
		// abort it only to throw "Nothing to compact", the override rejects
		// without touching upstream — the run must survive.
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(true);
		fake.findCompactionBlocker = () => "Nothing to compact (session too small)";

		await assert.rejects(callCompact(fake), /Nothing to compact \(session too small\)/);
		expect(compactSpy).not.toHaveBeenCalled();
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.sendCustomMessage).not.toHaveBeenCalled();
	});

	it("short-circuits an idle compact() that has nothing to compact", async () => {
		// Same pre-flight on the idle path (roam-desktop session 01a247ec):
		// upstream would emit compaction_start and then fail with
		// "Compaction failed: Nothing to compact (session too small)" for a
		// no-op, rendered as a failure banner right after a successful
		// compaction. No events, no abort, no resume.
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);
		fake.findCompactionBlocker = () => "Nothing to compact (session too small)";

		await assert.rejects(callCompact(fake), /Nothing to compact/);
		expect(compactSpy).not.toHaveBeenCalled();
		expect(fake.sendCustomMessage).not.toHaveBeenCalled();
	});

	it("clears stale tool results in the retained tail after a successful compaction", async () => {
		vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);
		const clear = vi.fn();
		fake.applyCompactionTailMicroCompact = clear;

		await callCompact(fake);

		expect(clear).toHaveBeenCalledTimes(1);
	});

	it("leaves the retained tail alone when the compaction fails", async () => {
		vi.spyOn(UpstreamAgentSession.prototype, "compact").mockRejectedValue(new Error("boom"));
		const fake = makeFakeSession(false);
		const clear = vi.fn();
		fake.applyCompactionTailMicroCompact = clear;

		await assert.rejects(callCompact(fake), /boom/);
		expect(clear).not.toHaveBeenCalled();
	});

	it("answers a duplicate compact() inside the resume-pending window with the landed result", async () => {
		// roam-desktop 01a28846: a second caller re-fired compaction from a
		// pre-compaction estimate right after the first one landed (93660 tokens
		// against the 52733 the fresh branch measures). Nothing was produced in
		// between — the resumed run had not started — so summarizing again only
		// re-summarizes the summary and keeps the aborted stub as the tail.
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);
		fake.compactionResumePending = true;
		fake.lastCompaction = COMPACTION_RESULT;

		const result = await callCompact(fake);

		assert.equal(result, COMPACTION_RESULT);
		expect(compactSpy).not.toHaveBeenCalled();
		expect(fake.sendCustomMessage).not.toHaveBeenCalled();
	});

	it("still compacts a request that arrives after the resumed run started", async () => {
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);
		// agent_start cleared the window: the run is live and new messages exist.
		fake.compactionResumePending = false;
		fake.lastCompaction = undefined;

		await callCompact(fake);

		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("does not dedupe a request while the resumed run is already streaming", async () => {
		// The window is "compacted, resumed run not started yet". Once it streams
		// there may be new output, so the request goes through the pre-flight
		// like any other — a shrinking no-op still rejects instead of silently
		// answering with an older result.
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(true);
		fake.compactionResumePending = true;
		fake.lastCompaction = COMPACTION_RESULT;
		fake.findCompactionBlocker = () => "Nothing to compact (session too small)";

		await assert.rejects(callCompact(fake), /Nothing to compact/);
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("retries a compaction that failed inside the resume-pending window", async () => {
		// A failed compaction leaves the resume pending but arms nothing: the
		// session was not shrunk, so a retry must reach upstream.
		const compactSpy = vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const fake = makeFakeSession(false);
		fake.compactionResumePending = true;
		fake.lastCompaction = undefined;

		await callCompact(fake);

		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("runs the whole operation inside the serialization queue", async () => {
		vi.spyOn(UpstreamAgentSession.prototype, "compact").mockResolvedValue(COMPACTION_RESULT);
		const order: string[] = [];
		const fake = makeFakeSession(true);
		fake.serializeCompaction = async (fn) => {
			order.push("serialize:start");
			const result = await fn();
			order.push("serialize:end");
			return result;
		};

		await callCompact(fake);

		assert.deepEqual(order, ["serialize:start", "serialize:end"]);
	});
});

describe("resumeAfterMidRunCompact", () => {
	it("logs instead of throwing when the resume message fails", async () => {
		const errors: unknown[] = [];
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		const sendCustomMessage = vi.fn().mockRejectedValue(new Error("queue full"));
		const fake = { sendCustomMessage };

		resumeAfterMidRunCompact(fake as never);

		await vi.waitFor(() => expect(errors).toHaveLength(1));
		expect(String(errors[0])).toContain("queue full");
	});
});
