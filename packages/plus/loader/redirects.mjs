// Redirect map: upstream source file (repo-relative, posix) -> plus wrapper (repo-relative, posix).
// The wrapper must import the original module via a relative path; since the importer then lives
// under packages/plus/, the resolve hook passes it through and no redirect loop occurs.
//
// This is the SHARED core table (both the roam CLI and the roam-sdk bundles). CLI-only
// redirects (coding-agent main.ts, cli/args.ts, settings-selector) live in
// packages/plus-cli/loader/redirects.mjs; the SDK's main.ts stub redirect lives in
// packages/plus-api/build/redirects.mjs.
export const REDIRECTS = new Map([
	["packages/coding-agent/src/core/compaction/compaction.ts", "packages/plus/src/coding-agent/core/compaction/compaction.ts"],
	["packages/coding-agent/src/core/agent-session.ts", "packages/plus/src/coding-agent/core/agent-session.ts"],
	["packages/coding-agent/src/core/model-resolver.ts", "packages/plus/src/coding-agent/core/model-resolver.ts"],
	// Hub profiles run on the shared agent dir; only auth.json, models.json and
	// settings.json are the profile's. This wrapper patches ModelRuntime.create so
	// paths a caller derived from the agent dir resolve to the profile's files and
	// the catalog cache stays shared; see its header.
	["packages/coding-agent/src/core/model-runtime.ts", "packages/plus/src/coding-agent/core/model-runtime.ts"],
	// Same split for credentials constructed without a path (`--auth-check`,
	// `--print-credential`): the no-argument default is the profile's auth.json.
	["packages/coding-agent/src/core/auth-storage.ts", "packages/plus/src/coding-agent/core/auth-storage.ts"],
	// Hub-profile settings layering: global scope = shared agent settings.json
	// deep-merged under the profile's settings.json (profile wins), with writes
	// routed back per key. Only active when a hub profile is selected
	// (ROAM_PROFILE_DIR, or an agent dir that is itself a profile dir).
	["packages/coding-agent/src/core/settings-manager.ts", "packages/plus/src/coding-agent/core/settings-manager.ts"],
	// Local-path package sources are persisted relative to the scope's settings
	// base, but upstream matches inputs against the manager's cwd only — hosts
	// that echo the listed source back from another cwd (pi-plus-desktop) could
	// not remove or update them. The wrapper widens the matching; see its header.
	["packages/coding-agent/src/core/package-manager.ts", "packages/plus/src/coding-agent/core/package-manager.ts"],
	// Hub profiles run on the shared agent dir: a loader constructed directly
	// with a profile agent dir still resolves/lists skills, prompts, themes and
	// packages from the shared base dir and builds its settings manager layered
	// against the profile. See packages/plus/src/coding-agent/core/resource-loader.ts.
	["packages/coding-agent/src/core/resource-loader.ts", "packages/plus/src/coding-agent/core/resource-loader.ts"],
	// Provider request timeouts: the socket must not cap a request at the
	// between-bytes idle timeout (undici's headersTimeout is a first-byte budget),
	// and the dispatcher is armed from SettingsManager.create so embedded hosts
	// honor the profile's httpIdleTimeoutMs too. Redirected because the CLI, the
	// RPC host and the SDK bundle all import the upstream path.
	["packages/coding-agent/src/core/http-dispatcher.ts", "packages/plus/src/coding-agent/core/http-dispatcher.ts"],
	// roam session-marker overlay: the transcript header gains an optional
	// `interactive` flag so headless runs (roam -p / rpc, SDK embeds without UI
	// handlers) stay out of user-facing session lists.
	["packages/coding-agent/src/core/session-manager.ts", "packages/plus/src/coding-agent/core/session-manager.ts"],
	["packages/coding-agent/src/core/defaults.ts", "packages/plus/src/coding-agent/core/defaults.ts"],
	// Folded shell cards: collapsed bash/powershell cards show only the command
	// line plus a hidden-line count instead of upstream's 5-line output preview;
	// failed commands keep the tail preview so the exit status stays visible.
	["packages/coding-agent/src/core/tools/renderers/bash.ts", "packages/plus/src/coding-agent/core/tools/renderers/bash.ts"],
	// Edit tool: `prepareArguments` also recovers a file path the model nested inside
	// `edits` (and a top-level `file_path`), so the call executes and its edit block
	// renders instead of stopping at `Validation failed: path: missing`.
	["packages/coding-agent/src/core/tools/edit.ts", "packages/plus/src/coding-agent/core/tools/edit.ts"],
	// roam owns provider login (`roam profile add <name> -p <provider>`, see
	// packages/plus/src/auth/login.ts), so the TUI /login flow is disabled: the
	// slash-commands wrapper drops the entry from the built-in list, the
	// interactive-mode wrapper stubs its runtime handler, and the auth-guidance
	// wrapper points the "no models/no key" messages at the profile login flow.
	["packages/coding-agent/src/core/auth-guidance.ts", "packages/plus/src/coding-agent/core/auth-guidance.ts"],
	["packages/coding-agent/src/core/slash-commands.ts", "packages/plus/src/coding-agent/core/slash-commands.ts"],
	[
		"packages/coding-agent/src/modes/interactive/interactive-mode.ts",
		"packages/plus/src/coding-agent/modes/interactive/interactive-mode.ts",
	],
	// Footer: right-aligned permission-mode indicator on the cwd line.
	[
		"packages/coding-agent/src/modes/interactive/components/footer.ts",
		"packages/plus/src/coding-agent/modes/interactive/components/footer.ts",
	],
	["packages/coding-agent/src/config.ts", "packages/plus/src/coding-agent/core/config.ts"],
	// Identity: the default system-prompt preamble names roam instead of pi, so a
	// session asked who it is answers roam (upstream's text says "running inside
	// pi"). A caller-supplied customPrompt or forceSystemPrompt still wins.
	[
		"packages/coding-agent/src/core/system-prompt.ts",
		"packages/plus/src/coding-agent/core/system-prompt.ts",
	],
	["packages/agent/src/agent.ts", "packages/plus/src/agent/agent.ts"],
	// Client identity: User-Agent reports "roam" instead of "pi" in provider usage logs.
	// Upstream moved the header from ai/src/utils/pi-user-agent.ts into the ClientIdentity
	// helpers in ai/src/utils/identity.ts (`formatUserAgent` / `getIdentityHeaders`).
	["packages/ai/src/utils/identity.ts", "packages/plus/src/ai/utils/identity.ts"],
	// Session-affinity headers on every provider request: upstream sends the session
	// id only for providers whose compat opts in (`sendSessionAffinityHeaders`,
	// auto-detected for OpenRouter); this fork's gateway routes and caches per
	// session for any model, so both session-capable API modules gain the headers
	// unconditionally (session_id / x-client-request-id / x-session-affinity /
	// x-session-id = the pi session UUID).
	["packages/ai/src/api/openai-completions.ts", "packages/plus/src/ai/api/openai-completions.ts"],
	["packages/ai/src/api/anthropic-messages.ts", "packages/plus/src/ai/api/anthropic-messages.ts"],
]);
