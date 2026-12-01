/**
 * Wrapper for packages/ai/src/api/anthropic-messages.ts.
 *
 * Pass-through except `stream`/`streamSimple`: requests carrying a session id
 * gain the session-affinity headers (`session-affinity.ts`). Upstream reserves
 * them for providers whose compat opts in; this fork's gateway routes per
 * session for any model, so they go out unconditionally.
 */
export * from "../../../../ai/src/api/anthropic-messages.ts";

import {
	type AnthropicOptions,
	stream as upstreamStream,
	streamSimple as upstreamStreamSimple,
} from "../../../../ai/src/api/anthropic-messages.ts";
import type { SimpleStreamOptions, StreamFunction } from "../../../../ai/src/types.ts";
import { withSessionAffinityHeaders } from "./session-affinity.ts";

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> =
	withSessionAffinityHeaders(upstreamStream);

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> =
	withSessionAffinityHeaders(upstreamStreamSimple);
