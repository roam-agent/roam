/**
 * Public type contract for the "roam" npm package's programmatic entry
 * (api.js). Hand-authored mirror of src/api.ts: the runtime is fully
 * self-contained in api.js (built from this repo with the roam override
 * layer baked in), so this file only needs to re-export the upstream SDK
 * types and declare the roam additions. A vitest drift guard
 * (test/api.test.ts) asserts every runtime export of src/api.ts appears here.
 */

export * from "@earendil-works/pi-coding-agent";

import type {
	ProgressCallback,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

import type {
	AgentSession,
	AgentSessionRuntime,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
	EventBus,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionError,
	ExtensionUIContext,
	InlineExtension,
	LoadedMcpConfig,
	LoadExtensionsResult,
	McpExposure,
	McpServerConfig,
	PromptTemplate,
	ResourceDiagnostic,
	SessionInfo,
	SlashCommandInfo,
	Skill,
	Theme,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

/** Options for running a Bash command through an embedding host. */
export type ExecuteBashOptions = NonNullable<Parameters<AgentSession["executeBash"]>[2]>;
/** Result of a Bash command run through an embedding host. */
export type ExecuteBashResult = Awaited<ReturnType<AgentSession["executeBash"]>>;
/** Runtime returned by `createPlusAgentSessionRuntime`, including host-owned Bash execution. */
export type PlusAgentSessionRuntime = AgentSessionRuntime & {
	executeBash(command: string, onChunk?: (chunk: string) => void, options?: ExecuteBashOptions): Promise<ExecuteBashResult>;
	abortBash(): void;
};

// Value import for the SessionManager static shadow below (the augmented
// instance side is reachable via interface merging; statics are not).
import { SessionManager as UpstreamSessionManager } from "@earendil-works/pi-coding-agent";

// roam runtime addition: the SettingsManager wrapper patches a setter +
// raw getter pair onto the upstream class next to its existing read-side
// getExternalEditorCommand (see packages/plus/src/coding-agent/core/settings-manager.ts).
// The write is queued like every other save — await manager.flush() to persist.
declare module "@earendil-works/pi-coding-agent" {
	interface SettingsManager {
		/** Persist the external editor command; undefined removes the key and
		 *  restores the $VISUAL/$EDITOR fallback (roam patch, runtime only). */
		setExternalEditorCommand(command: string | undefined): void;
		/** Raw persisted external editor command, undefined when unset — unlike
		 *  getExternalEditorCommand, no $VISUAL/$EDITOR fallback (roam patch). */
		getExternalEditorSetting(): string | undefined;
	}
}

// roam session overlay: the transcript header carries an optional
// `interactive` host-mode marker (false = headless run, hidden from user-facing
// history), NewSessionOptions accepts it, and every SessionInfo reports it.
// See packages/plus/src/coding-agent/core/session-manager.ts.
declare module "@earendil-works/pi-coding-agent" {
	interface SessionHeader {
		/** False when written by a headless host; undefined on pre-marker files. */
		interactive?: boolean;
	}
	interface NewSessionOptions {
		/** Per-session override of the process default (see setDefaultSessionInteractive). */
		interactive?: boolean;
	}
	interface SessionInfo {
		/** Copied from the transcript header; undefined when the file is unmarked. */
		interactive?: boolean;
	}
}

// roam session surface: the SDK bundle redirects the upstream core modules
// onto the packages/plus overlays, so at runtime the embedded classes carry
// these roam members. The published upstream package does not declare them
// (Override Policy: upstream stays pristine), so the contract adds them here:
// instance-side via interface merging, static-side via a shadowing class
// declaration (an explicit export shadows the star re-export above).
export interface RewindBackupRef {
	backup: string | null;
	mode?: number;
}

export interface RewindFileStats {
	filePath: string;
	insertions: number;
	deletions: number;
	willCreate: boolean;
	willDelete: boolean;
}

export interface RewindDiffStats {
	files: RewindFileStats[];
	insertions: number;
	deletions: number;
}

export interface RewindTargetInfo {
	entryId: string;
	text: string;
	hasCheckpoint: boolean;
}

export interface RewindRestoreResult {
	snapshotFound: boolean;
	filesChanged: string[];
}

export interface RewindOptions {
	restoreConversation?: boolean;
	restoreCode?: boolean;
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
}

export interface RewindResult {
	editorText?: string;
	cancelled: boolean;
	aborted?: boolean;
	summaryEntry?: unknown;
	restoreResult?: RewindRestoreResult;
}

declare module "@earendil-works/pi-coding-agent" {
	interface AgentSession {
		/** Slash commands invokable through prompt(): extension commands, prompt
		 *  templates, and `skill:<name>` entries — the TUI autocomplete set minus
		 *  interactive-mode-only builtins (roam overlay). */
		getSlashCommands(): SlashCommandInfo[];
		/** User messages on the active branch with whether a rewinder checkpoint exists (roam overlay). */
		getRewindTargets(): RewindTargetInfo[];
		/** Preview of file changes restoring the snapshot for a user message would make. */
		getRewindDiffStats(targetId: string): Promise<RewindDiffStats | undefined>;
		/** Rewind conversation and/or files to a user message (roam overlay). */
		rewind(targetId: string, options?: RewindOptions): Promise<RewindResult>;
	}
}

declare class SessionManager extends UpstreamSessionManager {
	/** Delete a persisted session transcript file (.jsonl); returns whether the
	 *  file was removed, throws for paths outside the session-file convention
	 *  (roam overlay). */
	static deleteSession(filePath: string): boolean;
	/** Case-insensitive substring search over session history: session name,
	 *  first user message, or any user/assistant message text; SessionInfo
	 *  entries ordered by last activity (roam overlay). */
	static search(
		query: string,
		sessionDir?: string,
		onProgress?: (loaded: number, total: number, partialSessions?: readonly SessionInfo[]) => void,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
}
export { SessionManager };

/** Session dir for a cwd under the agent dir's sessions tree (roam SDK
 *  re-export; the upstream barrel does not export this). */
export declare function getDefaultSessionDir(cwd: string, agentDir?: string): string;

// Mirrors of upstream-internal types the roam SDK surface exposes but the
// published upstream barrel does not re-export (kept pristine per the Override
// Policy). Shapes copied from packages/coding-agent/src/core.
export interface ConfiguredPackage {
	source: string;
	scope: "user" | "project";
	filtered: boolean;
	installedPath?: string;
}

export interface PackageUpdate {
	source: string;
	displayName: string;
	type: "npm" | "git";
	scope: "user" | "project";
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	eventBus?: EventBus;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	extensionFactories?: InlineExtension[];
	noExtensions?: boolean;
	/** Built-in extensions not to load, by name (such as `mcp`), even when settings or `-e` enable them. */
	disabledBuiltinExtensions?: string[];
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}

/** Declare whether this process counts as a human-driven host. Process-global
 *  (roam overlay) because session-replacing paths carry no per-call option. */
export declare function setDefaultSessionInteractive(interactive: boolean): void;
export declare function getDefaultSessionInteractive(): boolean;

/** Hidden roam extension factories for SDK hosts. `agentDir` (the session's
 *  agent dir) pins the hub profile for spawned sub-agent children (`--as`):
 *  SDK hosts set no PI_CODING_AGENT_DIR per session, so without the pin a
 *  child re-resolves the stored default profile and runs the session's model
 *  against that profile's endpoint. Unset falls back to the env (roam CLI). */
export declare function createPlusSdkExtensionFactories(agentDir?: string): InlineExtension[];

/** Default env-fallback binding: `createPlusSdkExtensionFactories()`. */
export declare const plusSdkExtensionFactories: InlineExtension[];

// --- roam-permissions (bypass | acceptEdits | auto | plan tool-call gate) ---

export type PermissionMode = "bypass" | "acceptEdits" | "auto" | "plan";

/** Canonical order; hosts cycle forward through this list on their shortcut. */
export declare const PERMISSION_MODES: PermissionMode[];

export declare const PERMISSION_MODE_LABELS: Record<PermissionMode, string>;

/**
 * Auto mode replaces "ask the human" with "ask the model": reads and
 * in-project edits run unattended, everything else is judged by an action
 * classifier (session model by default). A block is offered to the user for
 * override when a UI is present; with no UI the block is final. Paths holding
 * agent/VCS/startup configuration are denied before the classifier and are
 * never classifier-approvable.
 */

/** Verdict on one pending tool call. `unavailable` means "no verdict". */
export interface ClassifierDecision {
	status: "allow" | "block" | "unavailable";
	reason?: string;
}

/** What the classifier is shown about a pending call. */
export interface ClassifierAction {
	toolName: string;
	/** Human-readable one-liner (tool + arguments). */
	description: string;
	/** Truncated serialization of the tool input. */
	input?: string;
}

/** Signature of the judge: default model-backed, replaceable by hosts/tests. */
export type ActionClassifier = (
	action: ClassifierAction,
	ctx: ExtensionContext,
	signal?: AbortSignal,
) => Promise<ClassifierDecision>;

/** Consecutive-deny counter used to warn once when auto mode keeps blocking. */
export declare class DenialTracker {
	readonly maxConsecutive: number;
	constructor(maxConsecutive?: number);
	recordBlock(): number;
	recordAllow(): void;
	shouldNotify(): boolean;
}

/** Mutable holder shared between the host and the extension. */
export interface PermissionModeState {
	mode: PermissionMode;
	/** Auto-mode deny streak tracking; created lazily by the gate. */
	denials?: DenialTracker;
}

/** User-editable auto-mode policy bullets (`autoMode` setting). */
export interface AutoModeRules {
	allow: string[];
	deny: string[];
	environment: string[];
}

export declare function readAutoModeRules(cwd: string): AutoModeRules;
export declare function formatAutoModeRules(rules: AutoModeRules): string | undefined;
export declare function buildClassifierSystemPrompt(policyAddendum?: string): string;
export declare function buildClassifierUserPrompt(action: ClassifierAction, transcript: string): string;
export declare function buildTranscript(ctx: ExtensionContext, maxChars?: number): string;
export declare function parseClassifierResponse(
	text: string,
): { block: boolean; reason?: string } | undefined;
export declare function classifyAction(
	action: ClassifierAction,
	params: unknown,
): Promise<ClassifierDecision>;
export declare function createModelClassifier(options?: unknown): ActionClassifier;
/** Why writing `path` is denied in auto mode regardless of the classifier. */
export declare function autoModeWriteDenial(path: string, cwd: string): string | undefined;

export interface PermissionGateDeps {
	classifier?: ActionClassifier;
	state?: PermissionModeState;
}

export interface PermissionsExtensionOptions {
	/** Host-owned state; a fresh bypass-on holder is created when omitted. */
	state?: PermissionModeState;
	/** Called after every mode change, including host-side writes. */
	onModeChange?: (mode: PermissionMode) => void;
	/** Override the auto-mode action classifier (tests or a custom model). */
	classifier?: ActionClassifier;
}

export declare function parsePermissionMode(arg: string): PermissionMode | undefined;

export declare function gatePermissionToolCall(
	event: ToolCallEvent,
	mode: PermissionMode,
	ctx: ExtensionContext,
	deps?: PermissionGateDeps,
): Promise<ToolCallEventResult | undefined>;

/** Build the roam-permissions inline extension for a host. */
export declare function createPermissionsExtension(options?: PermissionsExtensionOptions): InlineExtension;

/**
 * Holder the plan extension couples to (see plan/index.ts): embedding hosts
 * (roam-desktop) inject a per-tab state via createPermissionsExtension,
 * and plan-mode engage/exit must read/write THAT holder, because the
 * permissions gate re-syncs the shared plan gate state from its own holder's
 * mode on every tool call — coupling to the module default would let the
 * first tool call silently tear plan mode down. Registered by the factory,
 * last-write-wins; falls back to the module default until one registers.
 */
export declare function setActivePermissionState(
	state: PermissionModeState,
	onModeChange?: (mode: PermissionMode) => void,
): void;
export declare function getActivePermissionState(): PermissionModeState;
/** Mirror a plan-side mode switch into the host UI (the registered onModeChange, if any). */
export declare function notifyActivePermissionModeChange(mode: PermissionMode): void;

/**
 * Pick from a host's dedicated plan-review dialog (roam-desktop renders
 * the plan as markdown with Claude Code style choices). "approveAcceptEdits" /
 * "approveAuto" / "approveBypass" approve AND select the post-approval
 * permission mode, so the plan runs with the chosen level of automation.
 * undefined = dismissed.
 */
export type PlanReviewDialogChoice =
	| "approveAcceptEdits"
	| "approveAuto"
	| "approveBypass"
	| "edit"
	| "stay";

/**
 * Optional ExtensionUIContext extension SDK hosts provide via
 * createPlusUIContext to take over the plan-review presentation.
 */
export interface PlanReviewDialogUI {
	planReview(plan: string): Promise<PlanReviewDialogChoice | undefined>;
}

/** One row of an ask_user question: the answer, plus how it reads. */
export interface AskQuestionOption {
	label: string;
	description?: string;
}

/**
 * Everything the ask_user tool knows about one question: the header chip, the
 * question itself, where it sits in the call, and the options with the
 * descriptions that make them worth reading.
 */
export interface AskQuestionRequest {
	header: string;
	question: string;
	options: AskQuestionOption[];
	/** 1-based position and the call's question count. */
	index?: number;
	total?: number;
	multiSelect?: boolean;
}

/**
 * The user's answer to one question. undefined from the handler means the whole
 * call was dismissed; an empty object means this question was skipped (the call
 * moves on). `labels` carries a multi-select answer, `text` a typed "Other".
 */
export interface AskQuestionAnswer {
	label?: string;
	text?: string;
	labels?: string[];
}

/**
 * Optional ExtensionUIContext extension SDK hosts provide via
 * createPlusUIContext to draw ask_user's question card instead of sequential
 * select/confirm dialogs.
 */
export interface AskQuestionDialogUI {
	askQuestion(request: AskQuestionRequest): Promise<AskQuestionAnswer | undefined>;
}

/** Split a trailing "(Recommended)" marker off an option label. */
export declare function splitRecommended(label: string): { label: string; recommended: boolean };

export interface PlusUIDialogHandlers {
	select(title: string, options: string[]): Promise<string | undefined>;
	confirm(title: string, message: string): Promise<boolean>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	editor?(title: string, prefill?: string): Promise<string | undefined>;
	/**
	 * Dedicated plan-review dialog (ExitPlanMode). The host renders the plan
	 * markdown and offers Claude Code style choices; "approveAcceptEdits" /
	 * "approveBypass" approve the plan AND set the post-approval permission
	 * mode. Return undefined when dismissed (stays in plan mode). Omit to fall
	 * back to the plain-text select.
	 */
	planReview?(plan: string): Promise<PlanReviewDialogChoice | undefined>;
	/**
	 * Dedicated ask_user question card: header chip, the question, progress
	 * through a multi-question call, and every option's description. Return
	 * undefined when the whole call is dismissed, or an empty answer to skip one
	 * question. Omit to fall back to sequential select/confirm dialogs.
	 */
	askQuestion?(request: AskQuestionRequest): Promise<AskQuestionAnswer | undefined>;
	notify?(message: string, type?: "info" | "warning" | "error"): void;
}

export declare function createPlusUIContext(handlers: PlusUIDialogHandlers): ExtensionUIContext;

// --- roam-session-recap failure feed (shared core, recap/events.ts) -------

/** Why a recap run failed: the auto-title call timed out, or the provider errored. */
export type RecapFailureReason = "timeout" | "error";

/** One failed session-recap run. */
export interface RecapFailure {
	/** Session that owned the recap run. */
	sessionId: string;
	reason: RecapFailureReason;
	/** Human-readable detail (timeout note or the provider error message). */
	message: string;
}

/**
 * Subscribe to session recap failures from every session in this process: the
 * auto-title LLM call (after the first prompt and after every compaction)
 * hitting its 30s timeout ("timeout") or a provider error ("error"). Fires
 * after each failed run; returns an unsubscribe function. In-process only —
 * hosts embed roam in-process, which this covers. Hosts that also wire
 * PlusUIDialogHandlers.notify receive the same failure as a transcript warning
 * through the notify bridge.
 */
export declare function subscribeToRecapFailures(
	listener: (failure: RecapFailure) => void,
): () => void;

/** Options shared by the package-maintenance entries. */
export interface PlusPackageMaintenanceOptions {
	/** Project directory for project-scope declarations (default `process.cwd()`). */
	cwd?: string;
	/** Agent dir holding user-scope settings.json (default pi's agent dir). */
	agentDir?: string;
	/**
	 * Caller-owned settings manager. When given, `cwd`/`agentDir`/
	 * `projectTrusted` are not used for settings resolution (the manager's own
	 * storage decides), and `agentDir` still defaults to pi's agent dir for
	 * install locations.
	 */
	settingsManager?: SettingsManager;
	/**
	 * Whether project-scope settings are honored (default true). Embedding
	 * hosts decide project trust themselves — mirroring
	 * `createPlusAgentSessionRuntime`'s `projectTrusted` — instead of pi's
	 * interactive trust prompt.
	 */
	projectTrusted?: boolean;
	/** Receives progress events from installs/updates (clone/npm stages). */
	onProgress?: ProgressCallback;
}

export interface PlusPackageInstallOptions extends PlusPackageMaintenanceOptions {
	/**
	 * Persist the source in the project's `.pi/settings.json` instead of the
	 * user settings. Requires a project-trusted settings manager.
	 */
	local?: boolean;
}

/** Configured packages from both scopes, in user-then-project order. Synchronous. */
export declare function listPackages(options?: PlusPackageMaintenanceOptions): ConfiguredPackage[];
/** Install a package source and persist it in settings (user scope unless `local`). */
export declare function installPackage(source: string, options?: PlusPackageInstallOptions): Promise<void>;
/** Remove a package source from settings; returns false when nothing matched. */
export declare function removePackage(source: string, options?: PlusPackageInstallOptions): Promise<boolean>;
/**
 * Reconcile installed packages with their configured sources (clone/npm ref
 * refreshes — pinned refs do not move). Pass `source` to update one package;
 * omit it to update everything in both scopes.
 */
export declare function updatePackages(source?: string, options?: PlusPackageMaintenanceOptions): Promise<void>;

/**
 * Drop every cached extension factory so the next session rebuilds them from
 * disk. The loader memoizes factories per resolved path for the life of the
 * process — right for a short-lived CLI run, but a long-lived host (desktop
 * app) would keep serving stale code after a package update. Call after a
 * successful install/remove/update.
 */
export declare function clearExtensionCache(): void;

// ---------------------------------------------------------------------------
// MCP server maintenance — the programmatic equivalent of `pi mcp
// list/add/remove/login/logout`. roam disables the TUI's /mcp commands, so
// hosts (desktop frontends, IDE adapters) manage MCP servers through these
// entries: config CRUD on the same two files pi loads (<agentDir>/mcp.json and
// a trusted project's <cwd>/.pi/mcp.json), live status checks, and the OAuth
// sign-in/out flow — all reusing pi's own MCP runtime. Re-exported from
// packages/plus-api/src/mcp.ts; the runtime bundle inlines the module.
// ---------------------------------------------------------------------------

/**
 * Copy of the type from packages/coding-agent/src/extensions/mcp/config.ts
 * (not exported by the upstream barrel). Only presentation keys are patchable;
 * connection config changes go through addMcpServer.
 */
export interface McpServerConfigPatch {
	enabled?: boolean | undefined;
	exposure?: McpExposure | undefined;
}

/** Host options locating the two MCP config files. */
export interface PlusMcpOptions {
	/** Project root whose `.pi/mcp.json` participates. Defaults to `process.cwd()`. */
	cwd?: string;
	/** Pi agent directory holding the global `mcp.json`. Defaults to `getAgentDir()`. */
	agentDir?: string;
	/** Whether the project may contribute local MCP config. Defaults to true. */
	projectTrusted?: boolean;
}

/** Options for writes choosing between the global and the project file. */
export interface PlusMcpEditOptions extends PlusMcpOptions {
	/** true targets `<cwd>/.pi/mcp.json`; false/undefined `<agentDir>/mcp.json`. */
	local?: boolean;
}

/** Options for updates that need to find the file actually defining the server. */
export interface PlusMcpUpdateOptions extends PlusMcpOptions {
	/**
	 * Where to write the patch. Omitted: the file that defines or overrides the
	 * server. "project" writes/creates a project override; "user" forces the
	 * global file.
	 */
	scope?: "user" | "project";
}

/** Absolute paths of the two mcp.json files for these options. */
export declare function getMcpConfigPaths(options?: PlusMcpOptions): { global: string; project: string };
/** Merged MCP config pi would start a session with; broken files report in `errors`, never throw. */
export declare function listMcpServers(options?: PlusMcpOptions): LoadedMcpConfig;
/** Validate a raw mcp.json entry pi's way without writing it: config or error string. */
export declare function validateMcpServer(name: string, raw: unknown): McpServerConfig | string;
/** Add or replace a server in the scope's mcp.json (validated first; invalid configs throw). */
export declare function addMcpServer(
	name: string,
	config: McpServerConfig,
	options?: PlusMcpEditOptions,
): { replaced: boolean; path: string };
/** Remove a server from the scope's mcp.json. Does not touch OAuth credentials. */
export declare function removeMcpServer(name: string, options?: PlusMcpEditOptions): { removed: boolean; path: string };
/** Patch `enabled`/`exposure` of an existing server without touching its connection config. */
export declare function updateMcpServer(
	name: string,
	patch: McpServerConfigPatch,
	options?: PlusMcpUpdateOptions,
): { path: string };

/** One server as `pi mcp list` reports it: static config plus live state when enabled. */
export interface McpServerStatus {
	name: string;
	scope: "global" | "project" | "extension";
	/** File defining the entry. */
	source: string;
	/** File overriding it, when a project override exists. */
	override?: string;
	enabled: boolean;
	/** Server-level exposure; pi defaults to "codemode". */
	exposure: string;
	/** `"stdio"` (command line) or the server URL. */
	transport: string;
	/** "disabled" when not enabled; otherwise the runtime state after a connect attempt. */
	state: "disabled" | "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed";
	/** Registered tool names (namespaced), empty unless connected. */
	tools: string[];
	/** Per-tool exposure overrides differing from `exposure`. */
	toolExposure?: Record<string, string>;
	resources?: boolean;
	error?: string;
}

/** Result of checkMcpServers. */
export interface PlusMcpCheckResult {
	servers: McpServerStatus[];
	/** Config-load problems (unreadable file, invalid entries). */
	errors: string[];
	/** Set when the project config exists but the project is not trusted. */
	note?: string;
}

/** Connect to every enabled server in parallel and report state/tools, like `pi mcp list`. */
export declare function checkMcpServers(options?: PlusMcpOptions): Promise<PlusMcpCheckResult>;

/** Options for loginMcpServer. */
export interface PlusMcpLoginOptions extends PlusMcpOptions {
	/** Open the authorization URL in the user's browser (hosts own shell access). */
	openUrl: (url: string) => void;
	/**
	 * Ask the user to paste the redirected URL when the loopback callback cannot
	 * reach this machine. Omitted: sign-in waits for the callback only.
	 */
	promptForRedirectUrl?: (signal: AbortSignal) => Promise<string | undefined>;
	/** Whole-flow timeout in ms. Defaults to 300000, like `pi mcp login`. */
	timeoutMs?: number;
	/** Cancels the flow with McpSignInCancelledError. */
	signal?: AbortSignal;
}

/** Default deadline for `pi mcp login`-equivalent sign-in. */
export declare const DEFAULT_MCP_LOGIN_TIMEOUT_MS: number;
/**
 * Run pi's OAuth sign-in for one configured server. An already-authenticated
 * server resolves immediately; `needs-auth` opens `openUrl` and waits for the
 * loopback callback. Returns the connected tool names; tokens are stored in
 * `<agentDir>/mcp-auth.json`.
 */
export declare function loginMcpServer(name: string, options: PlusMcpLoginOptions): Promise<string[]>;
/** Remove a server's stored OAuth credentials; false when it never signed in. */
export declare function logoutMcpServer(name: string, options?: PlusMcpOptions): boolean;

/** One stored OAuth credential record, keyed like `<agentDir>/mcp-auth.json`. */
export interface McpCredentialInfo {
	key: string;
	hasClientInformation: boolean;
	hasTokens: boolean;
	tokensExpireAt?: number;
}

/** Summarize `<agentDir>/mcp-auth.json` without secret material; empty when absent. */
export declare function listMcpCredentials(options?: PlusMcpOptions): McpCredentialInfo[];

export interface CreatePlusAgentSessionOptions extends CreateAgentSessionOptions {
	extensionFactories?: InlineExtension[];
	ui?: PlusUIDialogHandlers;
	/**
	 * Whether sessions this host writes count as user history (transcript header
	 * `interactive` flag, which history surfaces hide when false). Defaults to
	 * `ui !== undefined`. Process-global — set before creating sessions.
	 */
	interactive?: boolean;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: () => void;
	onError?: (error: ExtensionError) => void;
}

export declare function createPlusAgentSession(
	options?: CreatePlusAgentSessionOptions,
): Promise<CreateAgentSessionResult>;

export interface CreatePlusAgentSessionRuntimeOptions extends CreateAgentSessionOptions {
	extensionFactories?: InlineExtension[];
	ui?: PlusUIDialogHandlers;
	/**
	 * Whether sessions this host writes count as user history (transcript header
	 * `interactive` flag). Defaults to `ui !== undefined`. Process-global.
	 */
	interactive?: boolean;
	/** Overrides the runtime-routed actions (switchSession/fork/newSession/...)
	 *  the factory wires by default, same shape as bindExtensions' binding. */
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: () => void;
	onError?: (error: ExtensionError) => void;
	/** Called after every extension bind: the initial session and each session
	 *  replacement. Re-subscribe to the new session here; the previous
	 *  AgentSession object is disposed after a replacement. */
	onRebind?: (session: AgentSession) => void | Promise<void>;
	/** Project-trust flag for per-cwd SettingsManagers (default true). */
	projectTrusted?: boolean;
	/** Loader passthroughs (additionalSkillPaths, noSkills, systemPrompt, ...)
	 *  applied on every recreation; cwd/agentDir/settingsManager/extensionFactories are owned by the factory. */
	resourceLoaderOptions?: Omit<
		DefaultResourceLoaderOptions,
		"cwd" | "agentDir" | "settingsManager" | "extensionFactories"
	>;
}

/** Runtime-backed createPlusAgentSession: same roam layer and binding rules,
 *  but returns an AgentSessionRuntime with CLI-level session replacement
 *  (/cd, newSession, fork/clone, switchSession). The live session is
 *  `runtime.session` — it changes on every replacement; hosts must NOT call
 *  bindExtensions themselves. */
export declare function createPlusAgentSessionRuntime(
	options?: CreatePlusAgentSessionRuntimeOptions,
): Promise<PlusAgentSessionRuntime>;

/**
 * Profile management: the curated @roam-agent/roam-hub surface bundled into
 * api.js (profiles.json CRUD + per-profile materialized agent dirs). Types are
 * declared inline because pi-hub is not a dependency of this package — keep
 * them in sync with packages/hub/src/types.ts.
 */
export interface CustomModel {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	[key: string]: unknown;
}

/** Model list entry: a catalog model id, or a custom model definition. */
export type ModelEntry = string | CustomModel;

export interface Profile {
	provider?: string;
	model?: string;
	models?: ModelEntry[];
	thinking?: string;
	token?: string;
	url?: string;
	/** Arbitrary settings.json overrides, merged over the source agent settings.
	 *  A null value deletes the key from the materialized settings.json. */
	settings?: Record<string, unknown>;
}

export interface ProfilesData {
	profiles: Record<string, Profile>;
	default?: string;
	/** Per-directory profile memory: absolute cwd -> the profile the last
	 *  session launched from that directory used. Beats `default` at launch;
	 *  entries naming a removed profile are ignored. */
	directories?: Record<string, string>;
}

export interface AgentSettingsData {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	skills?: unknown;
	[key: string]: unknown;
}

export declare const THINKING_LEVELS: string[];

/** The model id of a model list entry (a plain catalog id, or a custom
 *  definition's `id`). */
export declare function modelId(entry: ModelEntry): string;

/** Source agent dir (PI_CODING_AGENT_DIR or ~/.pi/agent): profiles without an applied profile. */
export declare const AGENT_DIR: string;

export declare function loadProfiles(): ProfilesData;
export declare function findProfile(name: string): Profile | undefined;
export declare function getDefaultProfileName(): string | undefined;
export declare function setDefaultProfile(name: string): void;
export declare function clearDefaultProfile(): void;
/** Select a profile's default model (list position 1, materialized as
 *  settings.defaultModel); adds it when absent. Throws for an unknown profile,
 *  an empty model, or a new model beyond the 3-per-profile bound. */
export declare function setProfileDefaultModel(name: string, model: string): string;
export declare function addProfile(name: string, profile: Profile): void;
/** Append a model to a profile without selecting it; becomes the default when
 *  the profile had no model. Throws for an unknown profile, a duplicate or
 *  empty model, or a fourth model. */
export declare function addProfileModel(name: string, model: string): string;
export declare function updateProfile(name: string, profile: Profile): void;
export declare function removeProfile(name: string): void;
/** Remove a model from a profile; the default promotes to the next remaining
 *  model, and removing the last clears both `models` and `model`. A model not
 *  in the list is a no-op with a message; throws for an unknown profile. */
export declare function removeProfileModel(name: string, model: string): string;
export declare function renameProfile(oldName: string, newName: string): void;
export declare function profileDirFor(name: string): string;
/** The profile remembered for a working directory (the one the last session
 *  launched from it used), or undefined when none was recorded or the
 *  remembered profile no longer exists. */
export declare function getDirectoryProfile(cwd: string): string | undefined;
/** Remember `name` as the profile for `cwd`. Session creation calls this
 *  automatically when its agentDir is a materialized profile dir; hosts only
 *  need it to record choices made outside session creation. */
export declare function recordDirectoryProfile(cwd: string, name: string): void;
/** The profile a session started from `cwd` should run under: the directory's
 *  remembered profile, else the stored default, else undefined (plain pi). */
export declare function resolveProfileForDirectory(cwd: string): string | undefined;
/** The stored profile whose materialized dir is `agentDir`, or undefined when
 *  agentDir is not a profile dir. */
export declare function profileNameForAgentDir(agentDir: string): string | undefined;
export declare function materializeProfile(name: string, profile: Profile): string;
export declare function removeProfileDir(name: string): void;
export declare function syncProfilePackagesToSource(profileDir: string): boolean;

/**
 * Model availability for a host: the data behind `roam --list-models` and
 * `roam --as <profile> --list-models`, bundled into api.js
 * (packages/plus-api/src/models.ts). `listAvailableModels` resolves a stored
 * profile's dir exactly like a profile launch does (materializing it), then
 * reports what pi would offer there. The CLI prints a table; this API returns
 * the models plus `formatModelList`, which renders the CLI's text. The model
 * shape is declared inline because pi-ai is not a dependency of this package —
 * keep it in sync with packages/ai/src/types.ts.
 */
export interface AvailableModel {
	id: string;
	name: string;
	api: string;
	provider: string;
	baseUrl: string;
	input: readonly ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	headers?: Record<string, string>;
	/** Place among similar matches in model lists; lower sorts first, unset is 0. */
	rank?: number;
	/** Short note model lists show next to the model, such as "preset". */
	label?: string;
	type?: "chat";
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
	[key: string]: unknown;
}

/** Where `listAvailableModels` reads credentials and model config from. */
export interface ListModelsOptions {
	/** Stored profile name; its dir is materialized on every call, as
	 *  `roam --as <profile>` does, so its provider token, models.json and
	 *  model-input.json overrides all apply. */
	profile?: string;
	/** Explicit agent dir; wins over `profile`. Defaults to pi's agent dir. */
	agentDir?: string;
	/** Let the model catalog refresh over the network during init. Off by
	 *  default, as in the CLI. */
	allowModelNetwork?: boolean;
	/** Cancels the catalog and availability refresh. */
	signal?: AbortSignal;
}

/** Models pi offers for that agent dir or profile: credential-filtered and
 *  deduplicated, in registry order. */
export declare function listAvailableModels(options?: ListModelsOptions): Promise<readonly AvailableModel[]>;
/** Filter and order models as `roam --list-models <search>` does: fuzzy match
 *  over provider, id and label; sorted by provider, rank, id. Without a search
 *  the list is only sorted. */
export declare function searchModels(models: readonly AvailableModel[], search?: string): readonly AvailableModel[];
/** The text `roam --list-models` prints for these models: a header and one
 *  aligned row per model, the CLI's guidance when there are no models, or
 *  `No models matching "<search>"` when only the search comes up empty. */
export declare function formatModelList(models: readonly AvailableModel[], search?: string): string;

/**
 * Provider login: roam's programmatic provider login bundled into api.js
 * (packages/plus/src/auth/login.ts) — pi's interactive /login equivalent,
 * which roam disables in the TUI. The credential is persisted to
 * <agentDir>/auth.json, the same store pi reads at launch. The auth
 * vocabulary is declared inline because pi-ai is not a dependency of this
 * package — keep it in sync with packages/ai/src/auth/types.ts.
 */
export type AuthType = "api_key" | "oauth";

export interface ApiKeyCredential {
	type: "api_key";
	key?: string;
	env?: Record<string, string>;
}

export interface OAuthCredential {
	type: "oauth";
	refresh: string;
	access: string;
	expires: number;
	[key: string]: unknown;
}

export type Credential = ApiKeyCredential | OAuthCredential;

export interface AuthInfoLink {
	url: string;
	label?: string;
}

export type AuthPrompt = { signal?: AbortSignal } & (
	| { type: "text"; message: string; placeholder?: string }
	| { type: "secret"; message: string; placeholder?: string }
	| { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] }
	| { type: "manual_code"; message: string; placeholder?: string }
);

export type AuthEvent =
	| { type: "info"; message: string; links?: readonly AuthInfoLink[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

export interface AuthInteraction {
	signal?: AbortSignal;
	prompt(prompt: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
}

export interface LoginProviderOptions {
	/** Agent dir whose auth.json stores the credential. Defaults to the active agent dir. */
	agentDir?: string;
	/** Flow UI callbacks. Defaults to a terminal interaction (stdin prompts + browser). */
	interaction?: AuthInteraction;
	/** Cancels the flow. */
	signal?: AbortSignal;
	/** Force a login method; defaults to oauth when the provider offers it, then api_key. */
	method?: AuthType;
}

export declare function loginProvider(providerId: string, options?: LoginProviderOptions): Promise<Credential>;

/** Readline-based AuthInteraction for terminal use (prompts on stdin, auth URLs opened in the browser). */
export declare function createTerminalAuthInteraction(): AuthInteraction;

// ---------------------------------------------------------------------------
// task lists — file-backed per-session lists shared by the task tools, the CLI
// widget and SDK hosts (roam desktop). Re-exported from
// packages/plus/src/extensions/tasks/store.ts.
// ---------------------------------------------------------------------------

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface Task {
	id: string;
	subject: string;
	description: string;
	activeForm?: string;
	owner?: string;
	async?: boolean;
	status: TaskStatus;
	blocks: string[];
	blockedBy: string[];
	metadata?: Record<string, unknown>;
}

export interface TaskCreateInput {
	subject: string;
	description: string;
	activeForm?: string;
	owner?: string;
	async?: boolean;
}

export interface TaskUpdateInput {
	subject?: string;
	description?: string;
	activeForm?: string;
	owner?: string;
	async?: boolean;
	status?: TaskStatus | "deleted";
	addBlocks?: string[];
	addBlockedBy?: string[];
}

export type TaskUpdateResult =
	| { task: Omit<Task, "status"> & { status: TaskStatus | "deleted" }; updatedFields: string[] }
	| { error: string };

/** Listener notified with the full post-mutation task list. */
export type TaskListListener = (tasks: Task[]) => void;

export declare class TaskStore {
	static forList(listId: string): TaskStore;
	static forDir(listDir: string): TaskStore;
	create(input: TaskCreateInput): Promise<Task>;
	update(id: string, input: TaskUpdateInput): Promise<TaskUpdateResult>;
	get(id: string): Promise<Task | null>;
	clear(): Promise<number>;
	list(): Promise<Task[]>;
	/** Re-read the list and notify subscribers even when this process made no mutation. */
	refresh(): Promise<Task[]>;
	subscribe(listener: TaskListListener): () => void;
}

/** Subscribe to a list: an initial snapshot (best effort) and every mutation. */
export declare function subscribeToTasks(listId: string, listener: TaskListListener): () => void;
/** Re-read the list and fan it out to subscribers; hosts call this to refresh the UI. */
export declare function refreshTasks(listId: string): Promise<Task[]>;

// ---------------------------------------------------------------------------
// roam settings store — the `roam` block of the base agent
// ~/.pi/agent/settings.json (resolved through the hub-profile layering, so CLI
// and embedded hosts share exactly one store). Auto-compaction threshold
// percent and the context window cap are the typed keys;
// readRoamSettings/updateRoamSettings expose the block generically
// for host-owned keys (e.g. a desktop app's defaultPermissionMode, theme,
// sidebar width). Re-exported from packages/plus/src/context/plus-settings.ts;
// the runtime bundle inlines the module.
// ---------------------------------------------------------------------------

export interface PlusSettings {
	/** Percent (1-100) of the effective context window at which auto-compaction triggers. */
	autoCompactThresholdPercent?: number;
	/** Cap (tokens >= 32768) on the context window used for auto-compact math. */
	contextWindowCapTokens?: number;
}

/** Raw roam block including host-owned keys; {} when absent or malformed. */
export declare function readRoamSettings(): Record<string, unknown>;
/** Merge keys into the roam block under the settings-file lock; a key set to
 *  undefined is deleted; all other settings.json content is preserved. */
export declare function updateRoamSettings(patch: Record<string, unknown | undefined>): void;

/** Default threshold: 80% of the effective context window. */
export declare const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT: number;
export declare function getAutoCompactThresholdPercent(): number;
/** Persist a choice; undefined resets to the default (deletes the key). */
export declare function setAutoCompactThresholdPercent(percent: number | undefined): void;
export declare function formatAutoCompactThresholdPercent(percent: number): string;
export declare function parseAutoCompactThresholdChoice(choice: string): number;

/** Lowest accepted context window cap; undefined means no cap. */
export declare const MIN_CONTEXT_WINDOW_CAP_TOKENS: number;
export declare function getContextWindowCapTokens(): number | undefined;
export declare function setContextWindowCapTokens(tokens: number | undefined): void;
export declare function formatContextWindowCapTokens(tokens: number | undefined): string;
export declare function parseContextWindowCapChoice(choice: string): number | undefined;

// ---------------------------------------------------------------------------
// architect mode — the "architectMode" layered settings key and the
// positional craftsman/sage/courier model-role mapping for plan mode
// (re-exported from packages/plus/src/extensions/plan/architect.ts; the
// layered accessors live in packages/plus/src/coding-agent/core/
// settings-layers.ts). With architect mode on, plan mode plans with the
// profile's second model (the sage) and restores the pre-plan model on
// exit; the third model (courier) serves cheap side-calls (the auto-mode
// classifier). Roles without a declared model fall back to the first
// (craftsman); the second model is always pure sage.
// ---------------------------------------------------------------------------

import type { Model } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";

export interface ArchitectSettings {
	/** Master switch: swap to the sage model while plan mode is active. Default false. */
	enabled: boolean;
}

/** Effective architectMode settings for `cwd` (project > agent dir > base agent dir > ~/.pi, then defaults). */
export declare function readArchitectSettings(cwd: string): ArchitectSettings;

export interface ArchitectRoles {
	/** First model: the executor — the default session model. */
	craftsman: Model<any> | undefined;
	/** Second model: the planner, used while plan mode is active. The craftsman when no second model is declared. */
	sage: Model<any> | undefined;
	/** Third model: cheap side-call model (auto-mode classifier). The craftsman when no third model is declared. */
	courier: Model<any> | undefined;
}

/** Positional role mapping from the profile's declared model scope (craftsman first). */
export declare function resolveArchitectRoles(scoped: readonly ScopedModel[], current: Model<any> | undefined): ArchitectRoles;

export interface ArchitectSwapInput {
	/** The architectMode setting. */
	enabled: boolean;
	/** Whether plan mode is currently active. */
	planActive: boolean;
	/** The session's scoped models (the profile's declared list). */
	scoped: readonly ScopedModel[];
	/** The session's current model. */
	current: Model<any> | undefined;
	/** Whether the swap already engaged (bookkeeping). */
	applied: boolean;
	/** The model the swap switched to, undefined when it only recorded (bookkeeping). */
	appliedModel: Model<any> | undefined;
	/** The model active when plan mode engaged (bookkeeping). */
	prePlanModel: Model<any> | undefined;
}

export type ArchitectDecision =
	| { type: "engage"; sage: Model<any>; recordOnly: boolean }
	| { type: "restore"; model: Model<any> }
	| { type: "clear" }
	| { type: "none" };

/** Idempotent flip-detector for the architect swap (engage/restore/clear/none). */
export declare function decideArchitectSwap(input: ArchitectSwapInput): ArchitectDecision;

/** Read one custom layered settings key (project > agent dir > base agent dir > ~/.pi). */
export declare function readLayeredSetting<T>(
	cwd: string,
	key: string,
	validate: (value: unknown) => T | undefined,
): T | undefined;

/**
 * Persist a general key to the base agent settings.json (never the profile
 * layer, which would be pruned at the next materialization); a shadow copy
 * in the profile file is dropped so the new value wins. Returns false when
 * the main write failed.
 */
export declare function writeLayeredSetting(key: string, value: unknown): boolean;
