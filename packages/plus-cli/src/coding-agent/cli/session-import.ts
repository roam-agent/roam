/**
 * `roam import <path.md>`: restores a session dump written by `/export` into
 * the session store under its own id and hands the rest of the command line to
 * pi pointed at that file. Lives here because import runs before pi starts.
 */

import { resolvePath } from "../../../../coding-agent/src/utils/paths.ts";
import { importSessionMarkdown, SessionShareError } from "../../../../plus/src/coding-agent/core/session-share.ts";

/** Flags that pick the session to open; an import already picked one. */
const SESSION_SELECTION_FLAGS = new Set(["--session", "--session-id", "--fork", "-c", "--continue", "-r", "--resume"]);

export interface ImportCommand {
	/** The dump to restore, as typed (resolved against the cwd when read). */
	source: string;
	/** Everything after `import <path.md>`: pi's own flags and prompt. */
	rest: string[];
}

export const IMPORT_USAGE = "Usage: roam import <path.md> [pi options]";

/** The import command in `args`, or undefined for every other roam invocation. */
export function parseImportCommand(args: string[]): ImportCommand | undefined {
	if (args[0] !== "import") return undefined;
	const source = args[1];
	if (!source || source.startsWith("-")) throw new SessionShareError(IMPORT_USAGE);
	return { source, rest: args.slice(2) };
}

/**
 * Restores the dump and returns the arguments pi should run with: `--session
 * <imported file>` ahead of the caller's own flags. A path, not an id: the dump
 * is stored under the cwd recorded in it, which may not be the one we run in.
 */
export function runImportCommand(command: ImportCommand, sessionDir?: string): string[] {
	const conflicting = command.rest.find((arg) => SESSION_SELECTION_FLAGS.has(arg));
	if (conflicting) {
		throw new SessionShareError(`roam import already selects a session; drop ${conflicting}.`);
	}
	const imported = importSessionMarkdown(resolvePath(command.source), { sessionDir });
	console.error(
		imported.replaced
			? `Imported session ${imported.id}, replacing the stored copy`
			: `Imported session ${imported.id}`,
	);
	return ["--session", imported.path, ...command.rest];
}
