/**
 * Wrapper for packages/coding-agent/src/main.ts.
 *
 * Adds hub profile support on top of the original CLI entry:
 * - `roam completion <bash|zsh>` is owned by roam and dispatched before
 *   everything else; it prints a shell completion script and ends the process
 * - hub subcommands (`roam profile …`, `roam use`/`roam unuse`)
 *   are dispatched before pi starts and end the process
 * - `roam --as <name>` and the stored default profile resolve to a
 *   materialized isolated agent dir; PI_CODING_AGENT_DIR is set in-process
 *   before delegating (getAgentDir() is read lazily, so this is safe)
 * - anything else passes through untouched, with the roam welcome banner
 *   registered as a hidden built-in extension (TUI startup header) and, before
 *   extensions load, as the startup header itself (see ui/banner.ts)
 */
export * from "../../../coding-agent/src/main.ts";

import type { LaunchPlan } from "@roam-agent/roam-hub";
import {
	dispatchHubCommand,
	findProfile,
	HUB_SUBCOMMANDS,
	materializeProfile,
	recordDirectoryProfile,
	resolveLaunch,
} from "@roam-agent/roam-hub";
import { ENV_AGENT_DIR, getAgentDir } from "../../../coding-agent/src/config.ts";
import type { MainOptions } from "../../../coding-agent/src/main.ts";
import { main as upstreamMain } from "../../../coding-agent/src/main.ts";
import { createTerminalAuthInteraction, loginProvider } from "../../../plus/src/auth/login.ts";
import { ENV_BASE_AGENT_DIR } from "../../../plus/src/coding-agent/core/profile-settings.ts";
import { setDefaultSessionInteractive } from "../../../plus/src/coding-agent/core/session-manager.ts";
import { setStartupHeader } from "../../../plus/src/coding-agent/modes/interactive/startup-header.ts";
import {
	createPermissionsExtension,
	registerAskUser,
	registerCd,
	registerContextGuard,
	registerDiagram,
	registerInit,
	registerMcpAutocomplete,
	registerMemory,
	registerPlan,
	registerRecap,
	registerSubagent,
	registerTasks,
	registerTextComment,
	registerUserHooks,
	registerWebSearch,
} from "../../../plus/src/extensions/index.ts";
import { withAutoCustomModels } from "../../../plus/src/hub/custom-models.ts";
import { dispatchCompletion } from "../completion/index.ts";
import { registerChanges, registerFancyDiff, registerPlainTools, registerTabTitle } from "../extensions/index.ts";
import { parseArgs } from "./cli/args.ts";
import { type ImportCommand, parseImportCommand, runImportCommand } from "./cli/session-import.ts";
import { createHubUnknownModelChecker } from "./hub-model-checker.ts";
import { createStartupHeader, registerBanner } from "./ui/banner.ts";
// Side-effect import: installs the interactive TUI's rolling auto-fold
// prototype patches (addMessageToChat folds previous turns on a new user
// message; handleEvent folds completed steps as the agent starts the next
// assistant message; PI_AUTO_FOLD_HISTORY=0 disables).
import "./ui/auto-fold-history.ts";
import { registerVim } from "./ui/vim/extension.ts";

// Flags upstream's `list` package command accepts (parsePackageCommand in
// coding-agent/src/package-manager-cli.ts); any other argument is rejected
// there with a usage error.
const LIST_COMMAND_FLAGS = ["-a", "--approve", "-na", "--no-approve", "-h", "--help"];

function isPackageListCommand(args: string[]): boolean {
	return args[0] === "list" && args.slice(1).every((arg) => LIST_COMMAND_FLAGS.includes(arg));
}

export async function main(args: string[], options?: MainOptions) {
	// Roam's banner takes the startup header slot before the first frame is drawn,
	// so the pi header upstream mounts there never shows while the managed rg/fd
	// download and the extension init run on a cold start (ui/banner.ts, plus's
	// startup-header seam). Only the interactive route renders it.
	setStartupHeader(createStartupHeader());
	// Plus-owned: completes the whole roam CLI (hub + native pi commands).
	if (args[0] === "completion") {
		try {
			dispatchCompletion(args.slice(1));
			return;
		} catch (err) {
			console.error("Error:", err instanceof Error ? err.message : String(err));
			process.exit(1);
		}
	}

	let plan: LaunchPlan;
	try {
		if (args[0] && HUB_SUBCOMMANDS.has(args[0])) {
			// `profile add <name> -p <provider>` with no credential — or an
			// explicit `--sign-in` on `profile add`/`profile update` — runs the
			// provider's login (OAuth page in the browser / API-key setup) and
			// persists it into the profile's isolated agent dir; hub cannot do
			// this itself (dependency-free), so the CLI injects the capability.
			await dispatchHubCommand(args, {
				login: async (context) => {
					const credential = await loginProvider(context.provider, {
						agentDir: context.profileDir,
						interaction: createTerminalAuthInteraction(),
					});
					// Hub overwrites the profile token with the sign-in result:
					// hand back the key an api-key login produced; an OAuth
					// credential has no single token — it stays in the profile's
					// auth.json and hub clears the field.
					return credential.type === "api_key" && credential.key ? { token: credential.key } : {};
				},
				// Classifies -m ids against pi's built-in catalog so unknown ids are
				// stored as custom model definitions (materialized into models.json)
				// instead of failing at pi run time.
				unknownModelChecker: createHubUnknownModelChecker(),
			});
			return;
		}
		plan = resolveLaunch(args);
	} catch (err) {
		console.error("Error:", err instanceof Error ? err.message : String(err));
		process.exit(1);
	}

	// resolveLaunch strips the launch-only `--as` flag; every step below builds
	// on the args pi should actually see.
	let launchArgs = plan.remainingArgs;

	// Plus-owned: `roam import <path.md>` restores a session shared from another
	// roam (the CLI counterpart of the TUI's `/export`). It is taken off the
	// command line here because pi would otherwise read it as an initial prompt.
	let importCommand: ImportCommand | undefined;
	try {
		importCommand = parseImportCommand(launchArgs);
		if (importCommand) launchArgs = importCommand.rest;
	} catch (err) {
		console.error("Error:", err instanceof Error ? err.message : String(err));
		process.exit(1);
	}

	if (plan.kind === "profile") {
		const profile = findProfile(plan.name);
		if (!profile) {
			console.error(`Error: Profile '${plan.name}' not found. Use 'roam profile list' to see available profiles.`);
			process.exit(1);
		}
		// `roam list` reports installed package paths. Launched under a profile,
		// those resolve through the materialized profile's symlinked npm dir
		// (…/profiles/<name>/npm → ~/.pi/agent/npm), so upstream prints the
		// profile path while the real files live in the shared base agent dir —
		// misleading next to find/fd, which don't follow symlinks. List is
		// read-only and profile-independent (packages and their install root are
		// shared across profiles), so run it against the base agent dir and the
		// reported paths come out canonical.
		if (!isPackageListCommand(plan.remainingArgs)) {
			// ENV_AGENT_DIR is the original config module's constant
			// ("PI_CODING_AGENT_DIR"); the plus config wrapper shadows only the
			// display name, not the env var layout. Record the pre-profile agent
			// dir first: ROAM_BASE_AGENT_DIR activates the runtime settings
			// layering in packages/plus/src/coding-agent/core/settings-manager.ts
			// (~/.pi/agent/settings.json below the profile's settings.json, profile
			// wins), which also makes the old packages exit-sync unnecessary —
			// `packages` is a general key now and is written straight to the base.
			process.env[ENV_BASE_AGENT_DIR] = getAgentDir();
			// profiles.json may hold plain ids pi's catalog does not know (desktop
			// saves, or profiles saved before classification existed); classify
			// them into custom model definitions so the materialized models.json
			// registers them and pi can resolve them at run time.
			const profileDir = materializeProfile(plan.name, withAutoCustomModels(profile, plan.name));
			process.env[ENV_AGENT_DIR] = profileDir;
			// Remember the profile for this directory: the next `roam` launch from
			// here resolves to it ahead of the stored default (see resolveLaunch).
			recordDirectoryProfile(process.cwd(), plan.name);
		}
	}

	if (importCommand) {
		try {
			// After the profile block: the store an import lands in follows the
			// agent dir, which a profile switches to the materialized profile dir.
			launchArgs = runImportCommand(importCommand, parseArgs(launchArgs).sessionDir);
		} catch (err) {
			console.error("Error:", err instanceof Error ? err.message : String(err));
			process.exit(1);
		}
	}

	// The upstream version check polls pi.dev for pi's release train, not roam's.
	process.env.PI_SKIP_VERSION_CHECK = "1";

	// Hidden built-ins: the roam welcome banner replaces pi's startup header in TUI
	// mode; roam-cd adds /cd, moving the session to a different working
	// directory (the session file relocates to the target cwd's session dir
	// with only its header cwd rewritten, then the runtime switches to it —
	// same conversation, new project context); roam-vim enables vim modal
	// editing when the "vim" setting is on;
	// roam-subagent delegates tasks to isolated sub-agent processes;
	// roam-tasks adds the TaskCreate/TaskUpdate/TaskList/TaskGet tools and the
	// /tasks command (ctrl+y); roam-memory adds per-project long-term memory
	// (memory_save/memory_recall tools, MEMORY.md index injected into the system
	// prompt, /memory command, background extraction of noteworthy facts at turn
	// end); roam-plan adds plan mode (EnterPlanMode /
	// ExitPlanMode tools, /plan command, ctrl+alt+p toggle) — a read-only
	// research phase whose plan file is the only writable target until the user
	// approves via ExitPlanMode; roam-ask-user adds the ask_user tool, letting
	// the model ask 1-4 structured questions (options, multi-select, free-text
	// Other) mid-task in TUI/RPC modes; roam-hooks fires command hooks
	// declared in settings.json under a "hooks" key on PermissionRequest /
	// PreToolUse / Stop analogues; roam-tab-title owns the terminal tab
	// title ("roam - [name -] dir") and prepends a spinner frame while the
	// agent is working; roam-plain-tools strips the background fills from
	// tool result blocks (upstream paints them pending/success/error) so tool
	// status reads as text, consistent with the subagent tool's word-based
	// status; roam-fancy-diff takes over the edit/write tool renderers in the
	// TUI: syntax-highlighted diff bodies, colored +/- markers, a dim
	// line-number gutter, +N −M change stats with a language badge, bold
	// word-level emphasis on modified lines, and an old-vs-new diff when write
	// overwrites an existing file (pre-image captured in a tool_call handler);
	// roam-init adds /init, which analyzes the codebase and creates
	// or improves AGENTS.md at the cwd root (pi already loads AGENTS.md into
	// every session, so the extension only owns the command); roam-web-search
	// adds WebSearch (provider chain over WEB_SEARCH_PROVIDER/*_API_KEY env vars,
	// keyless DuckDuckGo fallback last) and WebFetch (URL → text); roam-permissions
	// adds the /permissions command and the tool-call permission gate (bypass |
	// accept-edits | auto | plan; bypass is the default, so behavior stays pi-like until
	// the user switches — in TUI mode accept-edits prompts through the dialog UI);
	// roam-mcp-autocomplete lists MCP tools in the editor's slash completion
	// (/mcp__server__tool), so selecting one tells the agent which tool to use
	// (the inserted text matches no slash command and reaches the model as a prompt).
	// Merged with any caller-provided factories; upstream appends its own
	// built-ins (main.ts: extensionFactories = [...builtInExtensions, ...]).
	const merged: MainOptions = {
		...options,
		extensionFactories: [
			...(options?.extensionFactories ?? []),
			{ name: "roam-banner", factory: registerBanner, hidden: true },
			{ name: "roam-cd", factory: registerCd, hidden: true },
			{ name: "roam-vim", factory: registerVim, hidden: true },
			{ name: "roam-subagent", factory: registerSubagent, hidden: true },
			{ name: "roam-tasks", factory: registerTasks, hidden: true },
			{ name: "roam-memory", factory: registerMemory, hidden: true },
			{ name: "roam-plan", factory: registerPlan, hidden: true },
			createPermissionsExtension(),
			{ name: "roam-session-recap", factory: registerRecap, hidden: true },
			{ name: "roam-ask-user", factory: registerAskUser, hidden: true },
			{ name: "roam-hooks", factory: registerUserHooks, hidden: true },
			{ name: "roam-context-guard", factory: registerContextGuard, hidden: true },
			{ name: "roam-diagram", factory: registerDiagram, hidden: true },
			{ name: "roam-text-comment", factory: registerTextComment, hidden: true },
			{ name: "roam-init", factory: registerInit, hidden: true },
			{ name: "roam-web-search", factory: registerWebSearch, hidden: true },
			{ name: "roam-mcp-autocomplete", factory: registerMcpAutocomplete, hidden: true },
			{ name: "roam-tab-title", factory: registerTabTitle, hidden: true },
			{ name: "roam-plain-tools", factory: registerPlainTools, hidden: true },
			{ name: "roam-fancy-diff", factory: registerFancyDiff, hidden: true },
			{ name: "roam-changes", factory: registerChanges, hidden: true },
		],
	};
	// Declare the host mode for the session-header `interactive` marker before
	// upstream creates any session. Mirrors upstream resolveAppMode
	// (coding-agent/src/main.ts:112) without editing it: rpc/json/print runs are
	// headless, the TUI is not. roam spawned from a script (no TTY) counts as
	// headless for the same reason its output is not interactive.
	const parsedArgs = parseArgs(launchArgs);
	setDefaultSessionInteractive(
		!parsedArgs.print && parsedArgs.mode === undefined && !!process.stdin.isTTY && !!process.stdout.isTTY,
	);
	return upstreamMain(launchArgs, merged);
}
