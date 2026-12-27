/**
 * Wrapper for packages/coding-agent/src/core/agent-session.ts.
 *
 * Everything passes through to the upstream module except:
 * - AgentSession.compact -> serialized through a per-session queue; calls
 *   arriving while a compaction is in flight join it instead of queueing
 *   behind it; and upstream's "nothing to compact" failures are pre-flighted
 *   BEFORE its abort() (which by contract kills the run first, stranding the
 *   task for a compaction that does nothing) and before its compaction_start,
 *   so an idle no-op compaction (a re-fire on the just-shrunk session, whose
 *   branch fits keepRecentTokens) rejects silently instead of rendering
 *   "Compaction failed: Nothing to compact (session too small)".
 *   Upstream keeps the manual compaction's abort controller in a singleton
 *   field that any overlapping compaction's cleanup resets to undefined;
 *   overlapping manual compactions (e.g. context-guard's resume compaction
 *   plus a user /compact) then crash with "Cannot read properties of
 *   undefined (reading 'signal')" and never emit compaction_end, stranding the
 *   TUI's compaction indicator (see compaction/serialize.ts). Queueing the
 *   second one instead fixes the crash but strands the task a different way:
 *   it starts the moment the first compaction lands, aborts the
 *   freshly-resumed run, and fails with "Nothing to compact (session too
 *   small)" (see the override's comment).
 *   The override also resumes the interrupted task — whether the compaction
 *   lands or fails: compact() aborts an in-flight run by contract and never
 *   continues it, which stranded the task whenever context-guard fired its
 *   threshold/message-count trigger mid-run (or the user ran /compact during
 *   a run). When compact() started while a run was active, a silent
 *   continuation message re-engages the model afterwards (see
 *   compaction/resume.ts). PI_COMPACT_DEBUG=1 traces every compact() entry,
 *   join, and pre-flight block with a call stack to
 *   ~/.pi/agent/roam-compact-debug.log (see compaction/trace.ts).
 * - AgentSession.getContextUsage -> estimates context right after compaction instead
 *   of reporting "unknown" (see plus/src/context/usage.ts)
 * - AgentSession.compact -> after a successful compaction, clear stale tool
 *   results in the retained tail the compaction kept verbatim; this is the
 *   only micro-compact pass left (see plus/src/context/microcompact.ts)
 * - AgentSession constructor -> on Windows without any bash (no Git Bash, none
 *   on PATH) and no user-configured shellPath, the built-in "bash" tool can
 *   never succeed, so it is excluded and "powershell" takes its slot in the
 *   active toolset (see applyWindowsShellFallback below)
 * - AgentSession.getSlashCommands -> roam addition (no upstream equivalent):
 *   the session-executable slash-command set for embedding hosts, exposed on
 *   this subclass so the SDK bundle's redirects hand hosts the same class
 *   upstream factories use (see the getSlashCommands doc below)
 * - AgentSession.prompt -> prompts submitted while a compaction (or branch
 *   summary) is in flight are queued and re-dispatched when it settles,
 *   instead of being rejected by upstream's "Cannot submit a prompt while
 *   compaction is in progress" guard (extension commands still execute
 *   immediately). The TUI keeps its own compaction queue; SDK hosts
 *   (roam-desktop, RPC) previously lost the message to that rejection.
 * - AgentSession.steer -> roam steering, non-blocking (see
 *   plus/src/coding-agent/core/in-flight-tools.ts and background-tasks.ts):
 *   a slash command naming a registered extension command is deferred to the
 *   settle boundary instead of throwing while a run is active, and plain text
 *   detaches in-flight detachable tools (the roam bash wrapper, task_wait) —
 *   each resolves early with a placeholder result while its process keeps
 *   running as a background task, so the turn ends now and the message is
 *   delivered at the immediate inter-turn boundary. The placeholder makes the
 *   command's fate the model's decision: answer the message first, then
 *   continue with the task (task_wait), end it (task_kill), or leave it until
 *   it finishes. A steer never aborts anything. Non-detachable tools in
 *   flight keep upstream behavior: injection at the next inter-turn boundary.
 * - AgentSession.exportToRoam / exportSummaryMarkdown -> roam additions (no
 *   upstream equivalent): the shareable `.roam` archive `roam import` restores,
 *   and its readable half as plain markdown (see ./session-share.ts).
 * - AgentSession.rewind / getRewindTargets / getRewindDiffStats -> roam
 *   additions (no upstream equivalent): Claude Code-style rewind. Rewinds the
 *   conversation to a user message (same tree navigation as /tree, optional
 *   branch summary) and restores files touched by edit/write tools to their
 *   state at that message from transcript checkpoint snapshots (see ./rewind.ts).
 * - AgentSession constructor -> every tool is watched for hangs
 *   (tools/watched-tool.ts, hang-watchdog.ts): no tool has a default timeout,
 *   so a call still blocking the turn after 10 minutes is detached — the tool
 *   call resolves early with a placeholder the model can judge, while the call
 *   keeps running and its result is delivered as a `roam.tool-finished`
 *   message. The roam bash wrapper and task_wait own their detach race and are
 *   left untouched.
 */
export * from "../../../../coding-agent/src/core/agent-session.ts";

import type { ImageContent } from "@earendil-works/pi-ai";
import {
	type AgentSessionConfig,
	type PromptOptions,
	type QueuedInputDisposition,
	AgentSession as UpstreamAgentSession,
} from "../../../../coding-agent/src/core/agent-session.ts";
import { type CompactionResult, prepareCompaction } from "../../../../coding-agent/src/core/compaction/compaction.ts";
import type { ContextUsage, InputSource, ToolDefinition } from "../../../../coding-agent/src/core/extensions/types.ts";
import {
	type BranchSummaryEntry,
	getLatestCompactionEntry,
	type SessionEntry,
} from "../../../../coding-agent/src/core/session-manager.ts";
import type { SlashCommandInfo } from "../../../../coding-agent/src/core/slash-commands.ts";
import type { SourceInfo } from "../../../../coding-agent/src/core/source-info.ts";
import { getShellConfig } from "../../../../coding-agent/src/utils/shell.ts";
import { resumeAfterMidRunCompact } from "../../compaction/resume.ts";
import { createAsyncSerializer } from "../../compaction/serialize.ts";
import { traceCompactionCall } from "../../compaction/trace.ts";
import { applyCompactionMicroCompact } from "../../context/microcompact.ts";
import { getContextUsagePlus } from "../../context/usage.ts";
import { BackgroundTaskRegistry } from "./background-tasks.ts";
import { ToolHangWatchdog } from "./hang-watchdog.ts";
import { InFlightToolTracker } from "./in-flight-tools.ts";
import {
	computeRewindDiffStats,
	listRewindTargets,
	type RewindDiffStats,
	type RewindRestoreResult,
	type RewindTargetInfo,
	restoreRewindSnapshot,
} from "./rewind.ts";
import { writeSessionArchive, writeSessionSummary } from "./session-share.ts";
import { createDetachableBashToolDefinition } from "./tools/detachable-bash.ts";
import { createSkillToolDefinition, type LoadableSkill, SkillCatalog } from "./tools/skill.ts";
import { createTaskKillToolDefinition } from "./tools/task-kill.ts";
import { createTaskWaitToolDefinition } from "./tools/task-wait.ts";
import { watchToolLoadout } from "./tools/watched-tool.ts";

/**
 * Windows shell fallback: the built-in "bash" tool requires Git Bash (or bash
 * on PATH) and fails on every call otherwise, inside the model loop. When no
 * bash is resolvable and the user has not set shellPath, exclude "bash" and
 * swap it for "powershell" in the initial active toolset, so the model gets a
 * working shell with honest PowerShell semantics. Non-Windows platforms, a
 * user-set shellPath, and machines with a resolvable bash are untouched.
 */
export function applyWindowsShellFallback(config: AgentSessionConfig): AgentSessionConfig {
	if (process.platform !== "win32") return config;
	try {
		if (config.settingsManager.getShellPath()) return config;
		getShellConfig(); // throws on Windows when no bash is available
		return config;
	} catch {
		const active = [
			...new Set(
				(config.initialActiveToolNames ?? ["read", "bash", "edit", "write"]).map((name) =>
					name === "bash" ? "powershell" : name,
				),
			),
		];
		return {
			...config,
			excludedToolNames: [...new Set([...(config.excludedToolNames ?? []), "bash"])],
			initialActiveToolNames: active,
		};
	}
}

/** A prompt parked while a compaction is in flight, with its caller's settle hooks. */
interface DeferredCompactionPrompt {
	text: string;
	options?: PromptOptions;
	resolve: () => void;
	reject: (error: unknown) => void;
}

/** The upstream privates getSlashCommands and the skill tool read through a structural cast. */
interface SlashCommandSources {
	_extensionRunner?: {
		getRegisteredCommands(): { invocationName: string; description?: string; sourceInfo: SourceInfo }[];
	};
	_resourceLoader: {
		getSkills(): {
			skills: { name: string; description?: string; filePath: string; baseDir: string; sourceInfo: SourceInfo }[];
		};
	};
}

/**
 * Detach-capable tool injection (roam): shadows the built-in "bash" with the
 * detachable wrapper, registers "task_wait" and "task_kill" alongside it
 * (both bound to the session's BackgroundTaskRegistry) and always registers
 * the "skill" loader.
 * Custom tools shadow base tools by name in the upstream tool registry, so no
 * baseToolsOverride is needed (which would degrade the definitions to minimal
 * AgentTools). Detaching is skipped when "bash" is excluded — the Windows
 * PowerShell fallback — where nothing is detachable yet (carry-over).
 */
export function applyDetachableTools(
	config: AgentSessionConfig,
	taskRegistry: BackgroundTaskRegistry,
	skillCatalog: SkillCatalog,
): AgentSessionConfig {
	const detachable = !config.excludedToolNames?.includes("bash");
	const customTools: ToolDefinition[] = [];
	if (detachable) {
		const bash = createDetachableBashToolDefinition(config.cwd, taskRegistry, {
			commandPrefix: config.settingsManager.getShellCommandPrefix(),
			shellPath: config.settingsManager.getShellPath(),
		});
		customTools.push(
			bash as ToolDefinition,
			createTaskWaitToolDefinition(taskRegistry) as ToolDefinition,
			createTaskKillToolDefinition(taskRegistry) as ToolDefinition,
		);
	}
	// Cast: ToolDefinition's renderCall/renderResult are contravariant in the
	// typed args, so a concretely-typed definition is not assignable to the
	// untyped ToolDefinition the registry stores; runtime dispatch is typed.
	customTools.push(createSkillToolDefinition(skillCatalog) as ToolDefinition);

	const active = config.initialActiveToolNames ?? ["read", "bash", "edit", "write"];
	const injected = detachable ? ["task_wait", "task_kill", "skill"] : ["skill"];
	return {
		...config,
		customTools: [...customTools, ...(config.customTools ?? [])],
		initialActiveToolNames: [...new Set([...active, ...injected])],
	};
}

export class AgentSession extends UpstreamAgentSession {
	// Serializes manual compact() calls (resume-triggered, /compact, RPC, SDK)
	// so only one runs at a time; the queue waits for the previous compaction's
	// finally blocks as well, which is exactly what prevents the shared abort
	// controller from being cleared mid-handoff.
	private readonly serializeCompaction = createAsyncSerializer();

	// The manual compaction currently in flight, if any. Calls arriving while
	// this is set join it instead of queueing behind it (see the compact()
	// override). Cleared by the queued fn's settle, not before.
	private compactionInFlight: Promise<CompactionResult> | undefined;

	// A resume was dispatched after a compaction but its re-engaged run has
	// not started yet. Covers the window between the resume's fire-and-forget
	// dispatch and the run actually showing up as isStreaming (upstream defers
	// that dispatch across the settle boundary), so a compact() arriving there
	// still treats the task as active (pre-flight + resume). Cleared by the
	// resumed run's agent_start, not by the dispatch settling.
	private compactionResumePending = false;

	// Result of the compaction that landed most recently, held until the
	// resumed run starts. A compact() request inside that window has nothing
	// left to summarize (the branch was just rewritten), so it is answered with
	// this result instead of summarizing the summary (see the compact()
	// override). Undefined after a failed compaction, so a retry still runs.
	private lastCompaction: CompactionResult | undefined;

	// Set synchronously when compact() accepts a request and cleared when its
	// promise settles. Upstream's turn-boundary auto-compaction
	// (_compactBeforeNextAssistantResponse -> _exceedsCompactionThreshold, also
	// reached from the virtual-model route) re-checks the threshold right after
	// an extension's message_end ran; without this gate it started its own
	// summary while super.compact() was still aborting the run and waiting for
	// idle, so TWO compactions landed back-to-back: the winner at the real
	// crossing and the loser minutes later on the already shrunk branch
	// (production: session 01a296d5, tokensBefore 98032 then 48169, 36s apart).
	// The gate is read by the patched _exceedsCompactionThreshold below.
	compactionRequested = false;

	// In-flight tool calls for the detach-on-steer decision, fed by session
	// events (see in-flight-tools.ts).
	private inFlightTools = new InFlightToolTracker();

	// Detached background tasks owned by this session (see background-tasks.ts).
	private taskRegistry: BackgroundTaskRegistry;

	// Loaded skills for the "skill" tool, attached once the resource loader
	// exists (the tool itself is built before the session, see skill.ts).
	private skillCatalog: SkillCatalog;

	// Detaches a call that blocked the turn past the hang threshold (bash as a
	// background task, other tools as a watched call).
	private hangWatchdog: ToolHangWatchdog;

	// Slash commands received via steer() during a run; executed at the settle
	// boundary instead of throwing mid-run.
	private deferredSteerCommands: string[] = [];

	// Prompts submitted while a compaction (or branch summary) is in flight.
	// Upstream prompt() throws for that window before any queueing and the
	// TUI's compaction queue lives in interactive-mode, so SDK hosts
	// (roam-desktop, RPC) lost the message; the prompt is parked here and
	// re-dispatched once the compaction settles (see the prompt() override).
	private deferredCompactionPrompts: DeferredCompactionPrompt[] = [];

	// Active drain of deferredCompactionPrompts; one drain at a time, FIFO.
	private deferredCompactionDrain: Promise<void> | undefined;

	constructor(config: AgentSessionConfig) {
		const taskRegistry = new BackgroundTaskRegistry();
		const skillCatalog = new SkillCatalog();
		super(applyDetachableTools(applyWindowsShellFallback(config), taskRegistry, skillCatalog));
		this.taskRegistry = taskRegistry;
		this.skillCatalog = skillCatalog;
		// The skill tool resolves names late, so binding the catalog here is
		// enough for it to see every skill loaded by this session.
		this.skillCatalog.attach(() => this.loadableSkills());
		this.hangWatchdog = new ToolHangWatchdog(taskRegistry);
		this.hangWatchdog.start();
		// Must run before the first run: it wraps the tools the agent executes,
		// including every later loadout (see tools/watched-tool.ts).
		watchToolLoadout(this.agent, taskRegistry);

		// Completion delivery for detached calls: a follow-up into a live run, a
		// fresh run when idle (the sendCustomMessage delivery matrix). A task's
		// message carries the tool-shaped completion in `details` so hosts can
		// render it as a tool card; a watched tool call delivers its result as
		// text (see background-tasks.ts).
		taskRegistry.setNotifier(({ customType, content, details }) => {
			const delivery = this.isStreaming ? { deliverAs: "followUp" as const } : { triggerTurn: true };
			void this.sendCustomMessage({ customType, content, display: true, details }, delivery).catch(
				(err: unknown) => {
					console.error(
						`roam: detached call completion delivery failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				},
			);
		});

		// Detach-on-steer: track in-flight tools and drain slash commands
		// deferred by the steer() override when a run settles.
		this.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				this.inFlightTools.toolStarted(event.toolCallId);
			} else if (event.type === "tool_execution_end") {
				this.inFlightTools.toolEnded(event.toolCallId);
			} else if (event.type === "agent_end") {
				this.inFlightTools.clear();
			} else if (event.type === "agent_start") {
				// A run is live now, so isStreaming covers liveness from here on
				// (see compactionResumePending and the compact() override).
				this.compactionResumePending = false;
				this.lastCompaction = undefined;
			} else if (event.type === "agent_settled") {
				void this.runDeferredSteerCommands();
			}
		});
	}

	/** Kill remaining detached tasks so a closed session leaks no processes. */
	override dispose(): void {
		this.hangWatchdog.stop();
		this.taskRegistry.killAll();
		super.dispose();
	}

	override async prompt(text: string, options?: PromptOptions): Promise<void> {
		// Extension commands execute immediately, even during a run or a
		// compaction: upstream runs them before its compaction guard, and the
		// TUI lets them through during compaction as well.
		if ((options?.expandPromptTemplates ?? true) && text.startsWith("/") && this.findExtensionCommand(text)) {
			await super.prompt(text, options);
			return;
		}
		// Park a prompt submitted while a compaction (or branch summary) is in
		// flight instead of letting upstream's guard reject it. The call settles
		// with the re-dispatched prompt's fate after the compaction: queued into
		// the resumed run, or the starting prompt when the session is idle.
		if (this.shouldDeferPrompt()) {
			await new Promise<void>((resolve, reject) => {
				this.deferredCompactionPrompts.push({ text, options, resolve, reject });
				void this.drainDeferredCompactionPrompts();
			});
			return;
		}
		await this.dispatchPrompt(text, options);
	}

	/** Upstream's prompt path without the extension-command and compaction-deferral branches. */
	private async dispatchPrompt(text: string, options?: PromptOptions): Promise<void> {
		// Steer-mode prompts while streaming route through steer() so both entry
		// points share the detach-on-steer decision (see in-flight-tools.ts).
		if (options?.streamingBehavior === "steer" && this.isStreaming && !text.startsWith("/")) {
			await this.steer(text, options.images, { source: options.source });
			return;
		}
		await super.prompt(text, options);
	}

	/**
	 * True while upstream's prompt() would reject with "Cannot submit a prompt
	 * while compaction is in progress": manual compaction (upstream's controller
	 * or the plus wrapper's serialized compaction window) and branch summary.
	 * Auto-compaction during a live run is deliberately NOT included — the run
	 * is streaming and upstream queues the prompt into it.
	 */
	private isCompactionBlockingPrompt(): boolean {
		const internals = this as unknown as {
			_compactionAbortController?: AbortController;
			_branchSummaryAbortController?: AbortController;
		};
		return (
			this.compactionInFlight !== undefined ||
			internals._compactionAbortController !== undefined ||
			internals._branchSummaryAbortController !== undefined
		);
	}

	/** Whether prompt() should park the input: a blocking compaction, or a drain already in progress. */
	private shouldDeferPrompt(): boolean {
		return (
			this.isCompactionBlockingPrompt() ||
			this.deferredCompactionDrain !== undefined ||
			this.deferredCompactionPrompts.length > 0
		);
	}

	/** Waits until no compaction or branch summary blocks prompt submission. */
	private async waitForCompactionIdle(): Promise<void> {
		while (this.isCompactionBlockingPrompt()) {
			const inFlight = this.compactionInFlight;
			if (inFlight) {
				// The parked prompt is delivered whichever way the compaction ends;
				// the compaction's own rejection belongs to its caller.
				await inFlight.catch(() => undefined);
				continue;
			}
			await this.waitForIdle();
		}
	}

	/** Re-dispatches parked prompts in submission order once compaction settles. */
	private drainDeferredCompactionPrompts(): Promise<void> {
		if (!this.deferredCompactionDrain) {
			this.deferredCompactionDrain = (async () => {
				try {
					while (this.deferredCompactionPrompts.length > 0) {
						await this.waitForCompactionIdle();
						const entry = this.deferredCompactionPrompts.shift();
						if (entry) await this.deliverDeferredPrompt(entry);
					}
				} finally {
					this.deferredCompactionDrain = undefined;
				}
			})();
		}
		return this.deferredCompactionDrain;
	}

	/**
	 * Submits one parked prompt and resolves once it is accepted (started,
	 * queued or handled), so the next parked prompt follows immediately and
	 * queues into the run this one started instead of waiting behind its end.
	 * The caller's promise settles with the prompt's own outcome.
	 */
	private async deliverDeferredPrompt(entry: DeferredCompactionPrompt): Promise<void> {
		// Upstream requires a streamingBehavior while streaming. A prompt
		// submitted while the session looked idle (compacting) names none, and
		// after a mid-run compaction the resumed run is streaming — queue it as
		// a follow-up instead of failing the re-dispatch.
		const baseOptions: PromptOptions =
			entry.options?.streamingBehavior === undefined
				? { ...entry.options, streamingBehavior: "followUp" }
				: { ...entry.options };
		for (;;) {
			await this.waitForCompactionIdle();
			let accepted!: () => void;
			const acceptedPromise = new Promise<void>((resolve) => {
				accepted = resolve;
			});
			let retry = false;
			const options: PromptOptions = {
				...baseOptions,
				preflightResult: (disposition) => {
					entry.options?.preflightResult?.(disposition);
					accepted();
				},
			};
			this.dispatchPrompt(entry.text, options).then(
				() => {
					entry.resolve();
					accepted();
				},
				(error: unknown) => {
					// A compaction that started between the idle wait and the
					// dispatch re-parked the session; wait it out and retry.
					if (error instanceof Error && /compaction is in progress/i.test(error.message)) {
						retry = true;
					} else {
						entry.reject(error);
					}
					accepted();
				},
			);
			await acceptedPromise;
			if (!retry) return;
		}
	}

	/**
	 * steer() plus behavior (roam steering, non-blocking):
	 * - Slash input naming a registered extension command is deferred to the
	 *   settle boundary and executed there, instead of throwing mid-run.
	 * - Plain text detaches in-flight detachable tools (see
	 *   detachInFlightToolsForSteer): those calls resolve early with
	 *   placeholder results, the turn ends, and the message is delivered at
	 *   the immediate inter-turn boundary while the commands keep running as
	 *   background tasks. A steer never aborts anything. Non-detachable tools
	 *   in flight keep upstream behavior: injection at the next inter-turn
	 *   boundary.
	 */
	override async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			if (this.isStreaming && this.findExtensionCommand(text)) {
				this.deferredSteerCommands.push(text);
				return "queued";
			}
			return super.steer(text, images, options);
		}
		const disposition = await super.steer(text, images, options);
		this.detachInFlightToolsForSteer();
		return disposition;
	}

	/**
	 * Detach-on-steer: when every in-flight tool is detachable (registered
	 * with the BackgroundTaskRegistry — the roam bash wrapper and task_wait),
	 * resolve those calls early with placeholder results so the turn ends now
	 * and the just-queued steered message is delivered at the immediate
	 * inter-turn boundary. The commands keep running as background tasks.
	 * When the model is streaming (no tools in flight) or any non-detachable
	 * tool is in flight, do nothing — upstream inter-turn boundary delivery
	 * applies.
	 */
	private detachInFlightToolsForSteer(): void {
		if (!this.isStreaming) return;
		const inFlight = this.inFlightTools.inFlightToolCallIds();
		if (inFlight.size === 0) return;
		for (const toolCallId of inFlight) {
			if (!this.taskRegistry.isDetachable(toolCallId)) return;
		}
		this.taskRegistry.detachAll();
	}

	/** Returns the registered extension command matching the slash input, if any. */
	private findExtensionCommand(text: string): unknown {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const internals = this as unknown as { _extensionRunner: { getCommand(name: string): unknown } };
		return internals._extensionRunner.getCommand(commandName);
	}

	/** Executes slash commands deferred by steer() once the run has settled. */
	private async runDeferredSteerCommands(): Promise<void> {
		if (this.deferredSteerCommands.length === 0) return;
		const commands = this.deferredSteerCommands.splice(0);
		const execute = (
			this as unknown as { _tryExecuteExtensionCommand(text: string): Promise<void> }
		)._tryExecuteExtensionCommand.bind(this);
		for (const command of commands) {
			await execute(command);
		}
	}

	/**
	 * Clears stale tool results in the retained tail a compaction kept verbatim.
	 * Runs once per compaction; a failure must never break the compaction result.
	 */
	private applyCompactionTailMicroCompact(): void {
		try {
			applyCompactionMicroCompact(this.sessionManager);
		} catch (error) {
			console.error("roam: compaction micro-compact failed:", error);
		}
	}

	/**
	 * Slash commands invokable through prompt(): extension-registered
	 * commands, file prompt templates, and skills (as `skill:<name>`). This is
	 * the TUI autocomplete set minus the interactive-mode-only builtins. Reads
	 * the live runner, so extension reloads are reflected. roam addition for
	 * embedding hosts (e.g. a desktop composer's `/...` menu) — upstream's
	 * extension core recomputes the same set through a private closure, so the
	 * TUI/extension behavior is unchanged.
	 */
	getSlashCommands(): SlashCommandInfo[] {
		const internals = this as unknown as SlashCommandSources;
		const extensionCommands: SlashCommandInfo[] = (internals._extensionRunner?.getRegisteredCommands() ?? []).map(
			(command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension" as const,
				sourceInfo: command.sourceInfo,
			}),
		);
		const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
			name: template.name,
			description: template.description,
			source: "prompt" as const,
			sourceInfo: template.sourceInfo,
		}));
		const skills: SlashCommandInfo[] = internals._resourceLoader.getSkills().skills.map((skill) => ({
			name: `skill:${skill.name}`,
			description: skill.description,
			source: "skill" as const,
			sourceInfo: skill.sourceInfo,
		}));
		return [...extensionCommands, ...templates, ...skills];
	}

	/**
	 * The loaded skills as the "skill" tool needs them: name, description and
	 * the SKILL.md path the compaction recaps. Same structural cast as above.
	 */
	private loadableSkills(): LoadableSkill[] {
		const internals = this as unknown as SlashCommandSources;
		return internals._resourceLoader.getSkills().skills.map((skill) => ({
			name: skill.name,
			description: skill.description,
			filePath: skill.filePath,
			baseDir: skill.baseDir,
		}));
	}

	override compact(customInstructions?: string): Promise<CompactionResult> {
		traceCompactionCall({
			stage: "enter",
			customInstructions,
			isStreaming: this.isStreaming,
			joinActive: this.compactionInFlight !== undefined,
			resumePending: this.compactionResumePending,
		});
		// Join a compaction that is already in flight instead of queueing a
		// second one behind it. Production bug (roam-desktop session
		// 01a138f0): the context-guard fired its threshold compaction mid-run
		// (a 70s summary); a manual /compact issued during that window executed
		// immediately (the TUI checks queued-during-compaction input only after
		// the /compact intercept, and the desktop IPC path can race the same
		// way), the serializer queued it behind the running compaction, and it
		// started the moment the first landed — aborting the freshly-resumed
		// run (the resume's custom message never persisted) and then failing
		// prepareCompaction with "Nothing to compact (session too small)",
		// because the just-landed compaction had already shrunk the session. A
		// second caller asking to compact while a compaction is summarizing is
		// asking for exactly what is happening: hand it the in-flight result
		// (its customInstructions, if any, are dropped — the running
		// compaction cannot be re-parameterized).
		if (this.compactionInFlight) {
			traceCompactionCall({
				stage: "join",
				customInstructions,
				isStreaming: this.isStreaming,
				joinActive: true,
				resumePending: this.compactionResumePending,
			});
			return this.compactionInFlight;
		}
		// Answer a duplicate request with the compaction that just landed. The
		// window is "compacted, and the resumed run has not started yet": no new
		// message exists since the boundary, so a second summary can only
		// summarize the summary. A resumed run that is already streaming is not
		// deduped — it may hold new output, so it goes through the pre-flight
		// below (which rejects a shrinking no-op) like any other request.
		// Production bug (roam-desktop session 01a28846): right after a mid-run
		// compaction landed, a caller re-fired it from a pre-compaction estimate
		// (93660 tokens against the 52733 the fresh branch measures); the
		// duplicate kept the aborted stub as its retained tail, doubling the
		// summary cost and replacing a good compaction boundary with a worse one.
		if (!this.isStreaming && this.compactionResumePending && this.lastCompaction) {
			traceCompactionCall({
				stage: "duplicate",
				customInstructions,
				isStreaming: this.isStreaming,
				joinActive: false,
				resumePending: true,
				blocker: `already compacted (${this.lastCompaction.tokensBefore} tokens before)`,
			});
			return Promise.resolve(this.lastCompaction);
		}
		this.compactionRequested = true;
		const promise = this.serializeCompaction(async () => {
			// Capture before super.compact(): the manual path aborts the
			// in-flight run, so isStreaming is false long before the result
			// comes back. The resume-pending flag covers the window between a
			// previous compaction's resume dispatch and the re-engaged run
			// starting to stream. A run interrupted this way is never
			// continued upstream — it must be resumed whichever way the
			// compaction ends.
			const interruptedRun = this.isStreaming || this.compactionResumePending;
			// Pre-flight the "nothing to compact" failures BEFORE the abort, on
			// every call, idle or not. Upstream compact() starts with
			// `await this.abort()` and then emits compaction_start, so a
			// compaction that turns out to have no material either kills the
			// running task for nothing (the stranding seen when a caller asks
			// for a second compaction ~10ms after one landed, outside the join
			// window) or, on an idle session, emits the whole
			// start/failed-end pair for a no-op — which is the "Compaction
			// failed: Nothing to compact (session too small)" banner that
			// follows a successful compaction in roam-desktop (the guard fires
			// again on the just-shrunk session; the branch fits keepRecentTokens
			// and nothing can be summarized). Reject without aborting and
			// without events: the run survives, no failure line is rendered,
			// and callers that care get the reason from the rejection.
			const blocker = this.findCompactionBlocker();
			if (blocker) {
				traceCompactionCall({
					stage: "block",
					customInstructions,
					isStreaming: this.isStreaming,
					joinActive: false,
					resumePending: this.compactionResumePending,
					blocker,
				});
				throw new Error(blocker);
			}
			try {
				const result = await super.compact(customInstructions);
				// Clearing runs on the projection, which now starts at this
				// compaction's boundary: only the retained tail is touched.
				this.applyCompactionTailMicroCompact();
				this.lastCompaction = result;
				return result;
			} finally {
				// Resume on BOTH paths: super.compact() aborted the run before
				// it could fail (summary provider error, cancellation, a race
				// past the pre-flight), and a failed compaction must not leave
				// the task stranded either — the abort was for nothing.
				if (interruptedRun) {
					// The flag stays up until the resumed run starts (the
					// constructor clears it on agent_start), not until the dispatch
					// promise settles: upstream's sendCustomMessage DEFERS a
					// triggerTurn action while the session is emitting
					// agent_settled and resolves immediately, so clearing on the
					// dispatch would report an idle session while the resume is
					// still owed — the window in which the guard's re-fire reached
					// upstream's idle path. Only a failed dispatch (nothing will
					// ever start) clears it here.
					this.compactionResumePending = true;
					void resumeAfterMidRunCompact(this).then((dispatched) => {
						if (!dispatched) this.compactionResumePending = false;
					});
				}
			}
		});
		this.compactionInFlight = promise;
		// Settle handler on the queued promise itself: clears the join target
		// once this compaction (and its resume dispatch) has finished, so a
		// call that arrives a beat later starts a fresh compaction.
		void promise
			.catch(() => {})
			.finally(() => {
				this.compactionRequested = false;
				if (this.compactionInFlight === promise) this.compactionInFlight = undefined;
			});
		return promise;
	}

	/**
	 * Replicates upstream compact()'s pre-abort failure checks (model missing
	 * excepted — a run always has one): returns the message compact() would
	 * throw with after aborting the run, or undefined when there is material
	 * to compact. Same prepareCompaction inputs, same throw sites, kept in
	 * sync with packages/coding-agent/src/core/agent-session.ts compact().
	 * Pure: no events, no abort, no writes.
	 */
	private findCompactionBlocker(): string | undefined {
		const model = this.model;
		if (!model) return undefined; // let the idle/no-run upstream path report it
		const settings = this.settingsManager.getCompactionSettings(model);
		const pathEntries = this.sessionManager.getBranch();
		if (!hasNewWorkSinceLastCompaction(pathEntries)) return "Already compacted";
		if (prepareCompaction(pathEntries, settings)) return undefined;
		const lastEntry = pathEntries[pathEntries.length - 1];
		if (lastEntry?.type === "compaction") return "Already compacted";
		return "Nothing to compact (session too small)";
	}

	override getContextUsage(): ContextUsage | undefined {
		return getContextUsagePlus(this);
	}

	/**
	 * Writes the session as a `.roam` archive and returns the path. The archive
	 * carries the session record itself (header and parent chain) beside a readable
	 * summary, so `roam import` restores this exact session id elsewhere.
	 */
	exportToRoam(outputPath?: string): string {
		return writeSessionArchive(this.sessionManager, outputPath);
	}

	/** Writes only the readable summary of the session as markdown, and returns the path. */
	exportSummaryMarkdown(outputPath: string): string {
		return writeSessionSummary(this.sessionManager, outputPath);
	}

	/**
	 * User messages on the active branch that rewind can target, with whether a
	 * file checkpoint exists for each (Claude Code-style message picker data).
	 */
	getRewindTargets(): RewindTargetInfo[] {
		return listRewindTargets(this.sessionManager.getBranch(), this.sessionManager.getEntries());
	}

	/**
	 * Diff stats for restoring files to `targetId`'s checkpoint (what the code
	 * restore would change on disk right now), or undefined when there is none.
	 */
	getRewindDiffStats(targetId: string): Promise<RewindDiffStats | undefined> {
		return computeRewindDiffStats(this.sessionManager.getEntries(), targetId);
	}

	/**
	 * Rewind the session to a user message: move the conversation leaf to just
	 * before it (optionally summarizing the abandoned branch), then restore every
	 * checkpoint-tracked file to its state at that message. Code restore can be
	 * skipped with `restoreCode: false`; a cancelled/aborted navigation (summary
	 * refused or aborted) restores nothing.
	 */
	async rewind(
		targetId: string,
		options: {
			restoreConversation?: boolean;
			restoreCode?: boolean;
			summarize?: boolean;
			customInstructions?: string;
			replaceInstructions?: boolean;
			label?: string;
		} = {},
	): Promise<{
		editorText?: string;
		cancelled: boolean;
		aborted?: boolean;
		summaryEntry?: BranchSummaryEntry;
		restoreResult?: RewindRestoreResult;
	}> {
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry || targetEntry.type !== "message" || targetEntry.message.role !== "user") {
			throw new Error(`Rewind target ${targetId} is not a user message`);
		}
		if (!this.sessionManager.getBranch().some((entry) => entry.id === targetId)) {
			throw new Error("Rewind target is not on the current branch");
		}
		let navigation: {
			editorText?: string;
			cancelled: boolean;
			aborted?: boolean;
			summaryEntry?: BranchSummaryEntry;
		} = {
			cancelled: false,
		};
		if (options.restoreConversation !== false) {
			navigation = await this.navigateTree(targetId, {
				summarize: options.summarize,
				customInstructions: options.customInstructions,
				replaceInstructions: options.replaceInstructions,
				label: options.label,
			});
			if (navigation.cancelled) return navigation;
		}
		if (options.restoreCode === false) return navigation;
		const restoreResult = await restoreRewindSnapshot(() => this.sessionManager.getEntries(), targetId);
		return { ...navigation, restoreResult };
	}
}

export type { RewindDiffStats, RewindFileStats, RewindRestoreResult, RewindTargetInfo } from "./rewind.ts";

/**
 * True when the branch holds at least one completed piece of work after its
 * latest compaction boundary. Right after a compaction only the aborted
 * assistant stub (and custom bookkeeping messages) sit past the boundary, so a
 * compaction requested or checked there can only summarize the freshly written
 * summary. Production loop: two compactions landed 36 s apart — the first at
 * tokensBefore 98032, the second at 48169 (below the 88857 threshold), i.e. a
 * check that still measured the pre-compaction usage anchor triggered it.
 */
function hasNewWorkSinceLastCompaction(branch: readonly SessionEntry[]): boolean {
	const boundary = getLatestCompactionEntry([...branch]);
	if (!boundary) return true;
	return branch.slice(branch.indexOf(boundary) + 1).some((entry) => {
		if (entry.type !== "message") return false;
		const message = entry.message;
		if (message.role !== "assistant") return true;
		return message.stopReason !== "aborted" && message.stopReason !== "error";
	});
}

// Upstream auto-compacts at the turn boundary (_compactBeforeNextAssistantResponse)
// and for a routed virtual model (inside prepareRequest), both through this
// TS-private method. Gate it while a plus compact() request is pending: that
// request aborts the run and summarizes once idle, so an upstream check here
// would race it and land a second compaction on the shrunk branch. Also gate
// it until new work exists past the latest compaction boundary — see
// hasNewWorkSinceLastCompaction.
const sessionPrototype = AgentSession.prototype as unknown as {
	compactionRequested: boolean;
	_exceedsCompactionThreshold(this: AgentSession, model: unknown, projection: unknown): boolean;
	_checkCompaction(this: AgentSession, assistantMessage: unknown, skipAbortedCheck?: boolean): Promise<void>;
};
const upstreamExceedsCompactionThreshold = sessionPrototype._exceedsCompactionThreshold;

sessionPrototype._exceedsCompactionThreshold = function (this: AgentSession, model, projection): boolean {
	if (this.compactionRequested) return false;
	if (!hasNewWorkSinceLastCompaction(this.sessionManager.getBranch())) return false;
	return upstreamExceedsCompactionThreshold.call(this, model, projection);
};

// The per-run check (_checkCompaction) decides the threshold case from
// buildSessionContext() messages with the un-redirected estimator inside the
// bundled SDK, where a retained pre-compaction assistant message's usage is
// still the latest anchor: right after a compaction it reads the old ~98k
// usage against a branch that really holds ~48k, and fires a second
// compaction (production: tokensBefore 98032 then 48169, 36s apart, zero user
// turns between them). Gate it on the same branch-state rule as above; the
// aborted stub a compaction leaves behind is not new work.
const upstreamCheckCompaction = sessionPrototype._checkCompaction;

sessionPrototype._checkCompaction = function (this: AgentSession, assistantMessage, skipAbortedCheck): Promise<void> {
	if (!hasNewWorkSinceLastCompaction(this.sessionManager.getBranch())) return Promise.resolve();
	return upstreamCheckCompaction.call(this, assistantMessage, skipAbortedCheck);
};
