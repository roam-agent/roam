/**
 * Tests for the session-affinity header injection
 * (`src/ai/api/session-affinity.ts`, wired into the provider-API wrappers via
 * `loader/redirects.mjs`): every request carrying a session id must send the
 * affinity headers, explicit caller headers must win, and requests without a
 * session id must pass through untouched.
 */
import { describe, expect, it } from "vitest";
import type { Model, SimpleStreamOptions, StreamOptions, TranscriptContext } from "../../../ai/src/types.ts";
import { createAssistantMessageEventStream } from "../../../ai/src/utils/event-stream.ts";
import { normalizeContext } from "../../../ai/src/utils/transcript.ts";
import { withSessionAffinityHeaders } from "../../src/ai/api/session-affinity.ts";

const model = {
	provider: "custom",
	id: "m",
	api: "openai-completions",
	baseUrl: "https://proxy.example/v1",
} as Model<"openai-completions">;
const context = normalizeContext({ messages: [] });

/** A stream function that records the options it was called with. */
function recordingStream() {
	const calls: (SimpleStreamOptions | undefined)[] = [];
	const streamFn = (
		_model: Model<"openai-completions">,
		_context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => {
		calls.push(options);
		return createAssistantMessageEventStream();
	};
	return { calls, streamFn };
}

describe("withSessionAffinityHeaders", () => {
	it("sends all affinity headers set to the session id", () => {
		const { calls, streamFn } = recordingStream();
		withSessionAffinityHeaders(streamFn)(model, context, { sessionId: "session-1" });

		expect(calls[0]?.headers).toEqual({
			session_id: "session-1",
			"x-client-request-id": "session-1",
			"x-session-affinity": "session-1",
			"x-session-id": "session-1",
		});
	});

	it("lets explicit caller headers win", () => {
		const { calls, streamFn } = recordingStream();
		withSessionAffinityHeaders(streamFn)(model, context, {
			sessionId: "session-1",
			headers: { "x-session-affinity": "pinned", "X-Custom": "yes" },
		});

		expect(calls[0]?.headers).toMatchObject({
			session_id: "session-1",
			"x-session-affinity": "pinned",
			"X-Custom": "yes",
		});
	});

	it("passes options through untouched without a session id", () => {
		const { calls, streamFn } = recordingStream();
		const options: StreamOptions = { headers: { "X-Custom": "yes" } };
		withSessionAffinityHeaders(streamFn)(model, context, options);

		expect(calls[0]).toBe(options);
	});

	it("keeps the other options intact", () => {
		const { calls, streamFn } = recordingStream();
		const signal = new AbortController().signal;
		withSessionAffinityHeaders(streamFn)(model, context, { sessionId: "session-1", signal, maxTokens: 128 });

		expect(calls[0]?.signal).toBe(signal);
		expect(calls[0]?.maxTokens).toBe(128);
		expect(calls[0]?.sessionId).toBe("session-1");
	});
});
