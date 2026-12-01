/**
 * Session-affinity header injection for the provider-API wrappers
 * (`openai-completions.ts`, `anthropic-messages.ts` next to this file).
 *
 * Upstream sends the session id only for providers whose compat opts in
 * (`sendSessionAffinityHeaders`, auto-detected for OpenRouter). This fork's
 * gateway routes and caches per session for any model behind it, so every
 * request that carries a session id gets the affinity headers, whatever the
 * provider. The names cover the conventions upstream knows plus OpenRouter's
 * `x-session-id`; all carry the same value.
 */

import type { Api, StreamFunction, StreamOptions } from "../../../../ai/src/types.ts";

/** Wrap a provider stream function so every request carries the session-affinity headers. */
export function withSessionAffinityHeaders<TApi extends Api, TOptions extends StreamOptions>(
	upstream: StreamFunction<TApi, TOptions>,
): StreamFunction<TApi, TOptions> {
	return (model, context, options) => {
		const sessionId = options?.sessionId;
		if (!sessionId) return upstream(model, context, options);
		return upstream(model, context, {
			...options,
			// Caller-supplied headers spread last so an explicit value wins.
			headers: {
				session_id: sessionId,
				"x-client-request-id": sessionId,
				"x-session-affinity": sessionId,
				"x-session-id": sessionId,
				...options.headers,
			},
		});
	};
}
