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
 * 2. /export and /import are re-described for session sharing: markdown is the
 *    default dump format, and importing one recreates the session under its own id
 *    (replacing a stored session with that id). The handlers live in the
 *    interactive-mode wrapper; .html/.jsonl still go through upstream.
 */
export * from "../../../../coding-agent/src/core/slash-commands.ts";

import {
	type BuiltinSlashCommand,
	BUILTIN_SLASH_COMMANDS as upstreamBuiltinSlashCommands,
} from "../../../../coding-agent/src/core/slash-commands.ts";

const SHARING_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "export",
		description: "Export the session as shareable markdown (or specify a path: .md/.html/.jsonl)",
		argumentHint: "[path]",
	},
	{
		name: "import",
		description: "Import a shared session under its own ID, replacing a stored session with that ID",
		argumentHint: "<path.md>",
	},
];

const REPLACED_COMMANDS = new Map<string, BuiltinSlashCommand>(
	SHARING_COMMANDS.map((command) => [command.name, command]),
);

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = upstreamBuiltinSlashCommands
	.filter((command) => command.name !== "login")
	.map((command) => REPLACED_COMMANDS.get(command.name) ?? command);
