/**
 * roam-rewind: Claude Code-style checkpoints and the /rewind command.
 *
 * Capture hooks:
 *   message_end (user)      take a snapshot of the files tracked so far,
 *                           keyed to the user message that starts the turn
 *   message_start/end       flush that snapshot once the user entry is persisted
 *   tool_call (edit/write)  record the pre-edit state of the target file; if
 *                           the prompt-time snapshot missed, create it now
 *
 * /rewind lists user messages on the active branch, shows what restoring the
 * snapshot would change on disk, and offers conversation-only, files-only,
 * both, or rewind-with-summary. Conversation rewind goes through the host's
 * `navigateTree` action (append-only transcript, same as /tree); file restore
 * uses the shared core in coding-agent/core/rewind.ts.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "../../../../coding-agent/src/core/extensions/types.ts";
import { isToolCallEventType } from "../../../../coding-agent/src/core/extensions/types.ts";
import { resolveToCwd } from "../../../../coding-agent/src/core/tools/path-utils.ts";
import {
	captureTrackedFiles,
	computeRewindDiffStats,
	findRewindSnapshot,
	isFileCheckpointingEnabled,
	lastUserMessageEntry,
	listRewindTargets,
	REWIND_CHECKPOINT_ENTRY_TYPE,
	type RewindBackupRef,
	type RewindCheckpointData,
	type RewindTargetInfo,
	readRewindSnapshots,
	recordRewindEdit,
	restoreRewindSnapshot,
} from "../../coding-agent/core/rewind.ts";

const PREVIEW_CHARS = 90;

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function preview(text: string): string {
	const normalized = oneLine(text);
	if (normalized === "") return "(attachment)";
	return normalized.length > PREVIEW_CHARS ? `${normalized.slice(0, PREVIEW_CHARS - 1)}…` : normalized;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function toolCallPath(event: { input: unknown }): string | undefined {
	// edit/write inputs accept `path` and the tolerated `file_path` alias.
	const input = event.input;
	if (typeof input !== "object" || input === null) return undefined;
	const raw = input as { path?: unknown; file_path?: unknown };
	if (typeof raw.path === "string" && raw.path !== "") return raw.path;
	if (typeof raw.file_path === "string" && raw.file_path !== "") return raw.file_path;
	return undefined;
}

export function registerRewind(pi: ExtensionAPI): void {
	let pendingFiles: Record<string, RewindBackupRef> | undefined;
	let captureSeq = 0;

	const appendCheckpoint = (data: RewindCheckpointData): void => {
		pi.appendEntry(REWIND_CHECKPOINT_ENTRY_TYPE, data);
	};

	async function capturePending(ctx: ExtensionContext): Promise<void> {
		if (!isFileCheckpointingEnabled()) return;
		const seq = ++captureSeq;
		try {
			const files = await captureTrackedFiles(ctx.sessionManager.getEntries());
			if (seq === captureSeq) pendingFiles = files;
		} catch {
			// Capture is best effort; tool_call still backfills a snapshot per edited path.
		}
	}

	function flushPending(ctx: ExtensionContext): void {
		if (!pendingFiles) return;
		const entries = ctx.sessionManager.getEntries();
		const userEntry = lastUserMessageEntry(ctx.sessionManager.getBranch());
		const files = pendingFiles;
		pendingFiles = undefined;
		if (!userEntry) return;
		const snapshots = readRewindSnapshots(entries);
		if (findRewindSnapshot(snapshots, userEntry.id)) return;
		appendCheckpoint({ messageId: userEntry.id, files });
	}

	pi.on("message_end", async (event, ctx) => {
		if (!isFileCheckpointingEnabled()) return;
		if (event.message.role === "user") {
			pendingFiles = undefined;
			await capturePending(ctx);
			return;
		}
		if (event.message.role === "assistant") flushPending(ctx);
	});

	pi.on("message_start", (_event, ctx) => {
		flushPending(ctx);
	});

	pi.on("turn_start", (_event, ctx) => {
		flushPending(ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isFileCheckpointingEnabled()) return;
		if (!isToolCallEventType("edit", event) && !isToolCallEventType("write", event)) return;
		const rawPath = toolCallPath(event);
		if (!rawPath) return;
		const userEntry = lastUserMessageEntry(ctx.sessionManager.getBranch());
		if (!userEntry) return;
		let absolutePath: string;
		try {
			absolutePath = resolveToCwd(rawPath, ctx.cwd);
		} catch {
			return;
		}
		try {
			await recordRewindEdit(() => ctx.sessionManager.getEntries(), absolutePath, userEntry.id, appendCheckpoint);
		} catch {
			// Never block a tool call because checkpointing failed.
		}
	});

	pi.registerCommand("rewind", {
		description: "Rewind the conversation and/or restore files to an earlier message",
		handler: async (args, ctx) => {
			await runRewindCommand(args, ctx);
		},
	});
}

async function runRewindCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const targets = listRewindTargets(ctx.sessionManager.getBranch(), ctx.sessionManager.getEntries());
	if (targets.length === 0) {
		ctx.ui.notify("No user messages to rewind to", "info");
		return;
	}

	// Newest first: the message you just sent is the usual rewind target.
	const ordered = [...targets].reverse();
	const labels = new Map<string, RewindTargetInfo>();
	const options = ordered.map((target, index) => {
		const label = `${index + 1}. ${preview(target.text)}${target.hasCheckpoint ? "" : "  (conversation only)"}`;
		labels.set(label, target);
		return label;
	});

	let selectedLabel: string | undefined;
	const directIndex = Number.parseInt(args.trim(), 10);
	if (Number.isInteger(directIndex) && directIndex >= 1 && directIndex <= ordered.length) {
		selectedLabel = options[directIndex - 1];
	} else {
		selectedLabel = await ctx.ui.select("Rewind to before which message?", options);
	}
	if (selectedLabel === undefined) return;
	const target = labels.get(selectedLabel);
	if (!target) return;

	const entries = ctx.sessionManager.getEntries();
	const stats = target.hasCheckpoint ? await computeRewindDiffStats(entries, target.entryId) : undefined;
	const hasCode = stats !== undefined;

	const restoreLabels = new Map<string, "both" | "conversation" | "code" | "summarize" | "nevermind">();
	const restoreOptions: string[] = [];
	if (hasCode) {
		const summary = `${plural(stats.files.length, "file")}, +${stats.insertions} -${stats.deletions}`;
		const both = `Restore conversation and files (${summary})`;
		restoreLabels.set(both, "both");
		restoreOptions.push(both);
		const conversation = "Restore conversation only";
		restoreLabels.set(conversation, "conversation");
		restoreOptions.push(conversation);
		const code = `Restore files only (${summary})`;
		restoreLabels.set(code, "code");
		restoreOptions.push(code);
	} else {
		const conversation = "Restore conversation only";
		restoreLabels.set(conversation, "conversation");
		restoreOptions.push(conversation);
	}
	const summarize = "Rewind and summarize the abandoned work";
	restoreLabels.set(summarize, "summarize");
	restoreOptions.push(summarize);
	const nevermind = "Never mind";
	restoreLabels.set(nevermind, "nevermind");
	restoreOptions.push(nevermind);

	const restoreChoice = await ctx.ui.select(`Rewind to "${preview(target.text)}"`, restoreOptions);
	if (restoreChoice === undefined) return;
	const action = restoreLabels.get(restoreChoice);
	if (!action || action === "nevermind") return;

	const wantsConversation = action === "both" || action === "conversation" || action === "summarize";
	const wantsCode = action === "both" || action === "code";

	if (wantsConversation) {
		try {
			const navigation = await ctx.navigateTree(target.entryId, { summarize: action === "summarize" });
			if (navigation.cancelled) return;
		} catch (error) {
			ctx.ui.notify(`Rewind failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
	}

	if (wantsCode) {
		try {
			const result = await restoreRewindSnapshot(() => ctx.sessionManager.getEntries(), target.entryId);
			if (!result.snapshotFound) {
				ctx.ui.notify("No file checkpoint exists for that message", "warning");
				return;
			}
			const changed = result.filesChanged.length;
			ctx.ui.notify(
				changed === 0
					? "Files already match the checkpoint"
					: `Restored ${plural(changed, "file")} to the checkpoint`,
				"info",
			);
		} catch (error) {
			ctx.ui.notify(`File restore failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
	} else if (wantsConversation) {
		ctx.ui.notify("Conversation rewound", "info");
	}
}
