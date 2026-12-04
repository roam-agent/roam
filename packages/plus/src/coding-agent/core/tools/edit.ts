/**
 * Roam's override of coding-agent's edit tool module.
 *
 * The same tool with one more argument repair: `prepareArguments` runs upstream's
 * (stringified `edits`, a lone edit object, the legacy top-level pair) and then
 * hoists a file path the model nested inside the edits, so a call like
 * `{ edits: [{ path, oldText, newText }] }` edits the file instead of failing
 * validation with `path: missing`. See ./edit-args.ts for the rules.
 *
 * Wired in by `packages/plus/loader/redirects.mjs`: consumers of the upstream
 * module path outside the plus packages get this module, and this module reaches
 * the original through a relative import, which redirects never apply to, so
 * nothing loops. Everything else stays upstream's and is re-exported as it is.
 */

import {
	createEditTool as createUpstreamEditTool,
	createEditToolDefinition as createUpstreamEditToolDefinition,
	type EditToolInput,
} from "../../../../../coding-agent/src/core/tools/edit.ts";
import { recoverEditArguments } from "./edit-args.ts";

export * from "../../../../../coding-agent/src/core/tools/edit.ts";

/**
 * Chain the recovery onto a tool's own `prepareArguments`, keeping every other
 * field. The result is cast back to `T` because TypeScript cannot express "the
 * same definition type with one method replaced".
 */
function withRecoveredArguments<T extends { prepareArguments?: (args: unknown) => unknown }>(tool: T): T {
	const upstream = tool.prepareArguments;
	return {
		...tool,
		prepareArguments: (input: unknown) => recoverEditArguments(upstream ? upstream(input) : input) as EditToolInput,
	} as T;
}

/**
 * The edit tool, with a `prepareArguments` that also recovers a nested path.
 * Same signature as upstream's `createEditToolDefinition`.
 */
export function createEditToolDefinition(
	...args: Parameters<typeof createUpstreamEditToolDefinition>
): ReturnType<typeof createUpstreamEditToolDefinition> {
	return withRecoveredArguments(createUpstreamEditToolDefinition(...args));
}

/** {@link createEditToolDefinition} as an executable tool, same repair. */
export function createEditTool(
	...args: Parameters<typeof createUpstreamEditTool>
): ReturnType<typeof createUpstreamEditTool> {
	return withRecoveredArguments(createUpstreamEditTool(...args));
}
