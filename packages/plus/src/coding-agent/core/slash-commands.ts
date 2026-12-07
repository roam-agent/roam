/**
 * Wrapper for packages/coding-agent/src/core/slash-commands.ts.
 *
 * Pass-through except BUILTIN_SLASH_COMMANDS:
 *
 * 1. The /login entry is dropped, so the TUI neither documents nor autocompletes
 *    it — roam moves provider login to `roam profile add <name> -p <provider>`,
 *    which stores credentials in the profile's isolated agent dir (the TUI dialog
 *    would write to whatever agent dir the session happens to run under). The
 *    interactive-mode wrapper stubs the runtime handler for typed "/login" as well.
 *
 * 2. /import is dropped, so the TUI neither documents nor autocompletes it. Both
 *    importers (upstream's JSONL one and the markdown dump one) replace a stored
 *    session under an id, which must not happen underneath the session that is
 *    running: importing is a step before a session exists, so it lives on the
 *    command line as `roam import <path.md>` (packages/plus-cli) and in the SDK
 *    as `importSessionMarkdown`.
 *
 * 3. /export is re-described for session sharing: markdown is the default dump
 *    format that `roam import` restores. The handler lives in the interactive-mode
 *    wrapper; .html/.jsonl still go through upstream.
 */
export * from "../../../../coding-agent/src/core/slash-commands.ts";

import {
	type BuiltinSlashCommand,
	BUILTIN_SLASH_COMMANDS as upstreamBuiltinSlashCommands,
} from "../../../../coding-agent/src/core/slash-commands.ts";

const SHARING_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "export",
		description: "Export the session as shareable markdown (restore it with `roam import <path.md>`)",
		argumentHint: "[path]",
	},
];

const REPLACED_COMMANDS = new Map<string, BuiltinSlashCommand>(
	SHARING_COMMANDS.map((command) => [command.name, command]),
);

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = upstreamBuiltinSlashCommands
	.filter((command) => command.name !== "login" && command.name !== "import")
	.map((command) => REPLACED_COMMANDS.get(command.name) ?? command);
