import { getDefaultProfileName, getDirectoryProfile, loadProfiles } from "./profiles.ts";

/** How the CLI should launch: under a materialized profile dir, or plain pi. */
export type LaunchPlan =
	| { kind: "profile"; name: string; remainingArgs: string[] }
	| { kind: "plain"; remainingArgs: string[] };

const PROFILE_FLAG = "--as";

function unknownProfile(name: string): Error {
	return new Error(`Profile '${name}' not found. Use 'roam profile list' to see available profiles.`);
}

/**
 * Resolve how a pi invocation should launch:
 * - `--as <name>` / `--as=<name>` selects a profile (flag is stripped
 *   from the args passed through to pi)
 * - otherwise the profile remembered for `cwd` applies (the one the last
 *   session launched from that directory used), when it still exists
 * - otherwise the stored default profile applies, when set
 * - otherwise the invocation runs as plain pi
 *
 * Throws when the requested `--as`/default profile does not exist; a stale
 * directory memory falls through instead.
 */
export function resolveLaunch(args: string[], cwd: string = process.cwd()): LaunchPlan {
	let name: string | undefined;
	const remaining: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === PROFILE_FLAG) {
			const value = args[i + 1];
			if (!value) {
				throw new Error("Error: --as expects a profile name. Use 'roam profile list' to see available profiles.");
			}
			name = value;
			i++;
		} else if (arg.startsWith(`${PROFILE_FLAG}=`)) {
			name = arg.slice(PROFILE_FLAG.length + 1);
			if (!name) {
				throw new Error("Error: --as expects a profile name. Use 'roam profile list' to see available profiles.");
			}
		} else {
			remaining.push(arg);
		}
	}

	if (name === undefined) {
		name = getDirectoryProfile(cwd);
	}
	if (name === undefined) {
		name = getDefaultProfileName(); // undefined when unset (plain pi)
	}

	if (name !== undefined) {
		if (!loadProfiles().profiles[name]) {
			throw unknownProfile(name);
		}
		return { kind: "profile", name, remainingArgs: remaining };
	}
	return { kind: "plain", remainingArgs: remaining };
}
