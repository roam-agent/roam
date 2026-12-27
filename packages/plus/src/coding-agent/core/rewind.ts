/**
 * File checkpoint history for rewind (Claude Code-style).
 *
 * Every user prompt takes a snapshot of the files the session has touched so
 * far. A file is "touched" the first time an edit/write tool is about to
 * modify it: its pre-edit bytes are captured into a content-addressed blob
 * store before the tool runs, and the current turn's snapshot records that
 * pre-edit state. Snapshots live in the session transcript as custom entries
 * (`roam-rewind-checkpoint`) keyed by the user message entry id, so fork and
 * resume carry them along automatically and the tree view hides them.
 *
 * Rewinding to a message restores every tracked file to the state recorded in
 * that message's snapshot: files created after it are unlinked, files modified
 * after it are copied back from the blob store, files whose first edit happened
 * later fall back to their earliest (pre-first-edit) backup. Unchanged files
 * are left alone. Diff stats are computed with `diffLines` against the same
 * snapshots so the picker can show what restoring would change.
 *
 * Blobs are immutable and content-addressed under
 * `<base agent dir>/file-history/blobs/<sha256>`, shared by every session and
 * profile of the install. Nothing is pruned yet; blobs are small, and the
 * transcript's snapshot entries are capped by MAX_REWIND_SNAPSHOTS on read.
 *
 * Set ROAM_DISABLE_FILE_CHECKPOINTING=1 to turn capture and restore off.
 */

import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { diffLines } from "diff";
import { getAgentDir } from "../../../../coding-agent/src/config.ts";
import type { CustomEntry, SessionEntry } from "../../../../coding-agent/src/core/session-manager.ts";
import { getBaseAgentDir } from "./profile-settings.ts";

export const REWIND_CHECKPOINT_ENTRY_TYPE = "roam-rewind-checkpoint";
export const MAX_REWIND_SNAPSHOTS = 100;

export interface RewindBackupRef {
	/** Content-addressed blob name (sha256 hex), or null when the file did not exist. */
	backup: string | null;
	/** Unix permission bits of the original file, when it existed. */
	mode?: number;
}

export interface RewindSnapshot {
	messageId: string;
	files: Record<string, RewindBackupRef>;
	timestamp?: string;
}

export interface RewindCheckpointData {
	messageId: string;
	files: Record<string, RewindBackupRef>;
}

export interface RewindFileStats {
	filePath: string;
	insertions: number;
	deletions: number;
	/** The file does not exist on disk at the snapshot (restore recreates it). */
	willCreate: boolean;
	/** The file exists on disk but not in the snapshot (restore deletes it). */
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

interface DiskFile {
	content: Buffer;
	mode: number;
}

const queuedRewindTasks = new Map<string, Promise<unknown>>();

/** Serializes checkpoint mutations per agent dir so parallel tool calls cannot lose paths. */
function enqueueRewindTask<T>(key: string, task: () => Promise<T>): Promise<T> {
	const previous = queuedRewindTasks.get(key) ?? Promise.resolve();
	const run = previous.then(task, task);
	queuedRewindTasks.set(
		key,
		run.then(
			() => undefined,
			() => undefined,
		),
	);
	return run;
}

export function isFileCheckpointingEnabled(): boolean {
	const value = process.env.ROAM_DISABLE_FILE_CHECKPOINTING;
	return value !== "1" && value !== "true";
}

export function rewindAgentDir(agentDir?: string): string {
	return agentDir ?? getBaseAgentDir() ?? getAgentDir();
}

export function rewindBlobsDir(agentDir?: string): string {
	return join(rewindAgentDir(agentDir), "file-history", "blobs");
}

function isBackupHash(value: string): boolean {
	return /^[0-9a-f]{64}$/.test(value);
}

function normalizeRefs(input: unknown): Record<string, RewindBackupRef> {
	if (typeof input !== "object" || input === null) return {};
	const files: Record<string, RewindBackupRef> = {};
	for (const [filePath, raw] of Object.entries(input as Record<string, unknown>)) {
		if (typeof raw !== "object" || raw === null) continue;
		const ref = raw as { backup?: unknown; mode?: unknown };
		if (ref.backup !== null && typeof ref.backup !== "string") continue;
		if (typeof ref.backup === "string" && !isBackupHash(ref.backup)) continue;
		files[filePath] = {
			backup: ref.backup,
			...(typeof ref.mode === "number" ? { mode: ref.mode } : {}),
		};
	}
	return files;
}

function checkpointDataOf(entry: SessionEntry): RewindCheckpointData | undefined {
	if (entry.type !== "custom" || entry.customType !== REWIND_CHECKPOINT_ENTRY_TYPE) return undefined;
	const data = (entry as CustomEntry<unknown>).data;
	if (typeof data !== "object" || data === null) return undefined;
	const raw = data as { messageId?: unknown; files?: unknown };
	if (typeof raw.messageId !== "string") return undefined;
	return { messageId: raw.messageId, files: normalizeRefs(raw.files) };
}

/** Rebuilds the ordered snapshot list from session entries (last update per message wins). */
export function readRewindSnapshots(entries: readonly SessionEntry[]): RewindSnapshot[] {
	const snapshots: RewindSnapshot[] = [];
	const indexByMessage = new Map<string, number>();
	for (const entry of entries) {
		const data = checkpointDataOf(entry);
		if (!data) continue;
		const snapshot: RewindSnapshot = { messageId: data.messageId, files: data.files, timestamp: entry.timestamp };
		const existing = indexByMessage.get(data.messageId);
		if (existing !== undefined) {
			snapshots[existing] = snapshot;
		} else {
			indexByMessage.set(data.messageId, snapshots.length);
			snapshots.push(snapshot);
		}
	}
	return snapshots.length > MAX_REWIND_SNAPSHOTS ? snapshots.slice(-MAX_REWIND_SNAPSHOTS) : snapshots;
}

export function findRewindSnapshot(
	snapshots: readonly RewindSnapshot[],
	messageId: string,
): RewindSnapshot | undefined {
	for (let i = snapshots.length - 1; i >= 0; i--) {
		if (snapshots[i].messageId === messageId) return snapshots[i];
	}
	return undefined;
}

function collectTrackedPaths(snapshots: readonly RewindSnapshot[]): string[] {
	const seen = new Set<string>();
	for (const snapshot of snapshots) {
		for (const filePath of Object.keys(snapshot.files)) seen.add(filePath);
	}
	return [...seen];
}

/**
 * State of a tracked path at the target snapshot. A path first tracked after
 * the target falls back to its earliest recorded backup (the pre-first-edit
 * state, which is what existed at the target).
 */
function resolveTargetRef(
	snapshots: readonly RewindSnapshot[],
	target: RewindSnapshot,
	filePath: string,
): RewindBackupRef | undefined {
	const own = target.files[filePath];
	if (own) return own;
	for (const snapshot of snapshots) {
		const ref = snapshot.files[filePath];
		if (ref) return ref;
	}
	return undefined;
}

function contentTextOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const item = part as { type?: unknown; text?: unknown };
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("");
}

/**
 * User messages on the active branch, in transcript order. Snapshot entries are
 * read from the whole session file so trees that share a file still resolve
 * checkpoints recorded on any branch.
 */
export function listRewindTargets(
	branchEntries: readonly SessionEntry[],
	allEntries: readonly SessionEntry[] = branchEntries,
): RewindTargetInfo[] {
	const snapshots = readRewindSnapshots(allEntries);
	const withCheckpoint = new Set(snapshots.map((snapshot) => snapshot.messageId));
	const targets: RewindTargetInfo[] = [];
	for (const entry of branchEntries) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		targets.push({
			entryId: entry.id,
			text: contentTextOf(entry.message.content),
			hasCheckpoint: withCheckpoint.has(entry.id),
		});
	}
	return targets;
}

/** Last user message entry on the branch, used to key a snapshot captured at prompt time. */
export function lastUserMessageEntry(
	entries: readonly SessionEntry[],
): Extract<SessionEntry, { type: "message" }> | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message.role === "user") return entry;
	}
	return undefined;
}

async function readDiskFile(filePath: string): Promise<DiskFile | null> {
	try {
		const [content, info] = await Promise.all([readFile(filePath), stat(filePath)]);
		return { content, mode: info.mode & 0o777 };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function storeBlob(blobsDir: string, content: Buffer): Promise<string> {
	const hash = createHash("sha256").update(content).digest("hex");
	const blobPath = join(blobsDir, hash);
	try {
		await stat(blobPath);
		return hash;
	} catch {
		// Not backed up yet — write it.
	}
	await mkdir(blobsDir, { recursive: true });
	const tempPath = join(blobsDir, `.${hash}.${process.pid}.${Date.now()}.tmp`);
	await writeFile(tempPath, content);
	await rename(tempPath, blobPath);
	return hash;
}

async function refForDiskFile(disk: DiskFile | null, blobsDir: string): Promise<RewindBackupRef> {
	if (!disk) return { backup: null };
	return { backup: await storeBlob(blobsDir, disk.content), mode: disk.mode };
}

async function readBlob(blobsDir: string, backup: string): Promise<Buffer | undefined> {
	if (!isBackupHash(backup)) return undefined;
	try {
		return await readFile(join(blobsDir, backup));
	} catch {
		return undefined;
	}
}

/**
 * Captures the current on-disk state of every tracked path. Used at prompt
 * submit time (and as a fallback when a snapshot has to be created lazily).
 */
export async function captureTrackedFiles(
	entries: readonly SessionEntry[],
	agentDir?: string,
): Promise<Record<string, RewindBackupRef>> {
	const snapshots = readRewindSnapshots(entries);
	const previous = snapshots.at(-1);
	const blobsDir = rewindBlobsDir(agentDir);
	const files: Record<string, RewindBackupRef> = {};
	for (const filePath of collectTrackedPaths(snapshots)) {
		try {
			const disk = await readDiskFile(filePath);
			const ref = await refForDiskFile(disk, blobsDir);
			const prior = previous?.files[filePath];
			files[filePath] = prior && prior.backup === ref.backup && prior.mode === ref.mode ? prior : ref;
		} catch {
			// Unreadable path (permissions, directory): keep the last known ref.
			const prior = previous?.files[filePath];
			if (prior) files[filePath] = prior;
		}
	}
	return files;
}

type AppendCheckpoint = (data: RewindCheckpointData) => void;

/**
 * Writes a snapshot for `messageId` covering all tracked files at their
 * current on-disk state. Serialized per agent dir.
 */
export function recordRewindSnapshot(
	getEntries: () => readonly SessionEntry[],
	messageId: string,
	append: AppendCheckpoint,
	agentDir?: string,
): Promise<void> {
	if (!isFileCheckpointingEnabled()) return Promise.resolve();
	const key = rewindBlobsDir(agentDir);
	return enqueueRewindTask(key, async () => {
		const files = await captureTrackedFiles(getEntries(), agentDir);
		append({ messageId, files });
	});
}

/**
 * Tracks the pre-edit state of `filePath` for the snapshot of `messageId`
 * (the current turn's user message). If that snapshot does not exist yet
 * (prompt-time snapshot missed), it is created now from the current state of
 * every tracked path plus this file; if the path is already tracked in the
 * snapshot, nothing is recorded — the earliest pre-edit state wins.
 */
export function recordRewindEdit(
	getEntries: () => readonly SessionEntry[],
	filePath: string,
	messageId: string,
	append: AppendCheckpoint,
	agentDir?: string,
): Promise<void> {
	if (!isFileCheckpointingEnabled()) return Promise.resolve();
	const key = rewindBlobsDir(agentDir);
	return enqueueRewindTask(key, async () => {
		const entries = getEntries();
		const snapshots = readRewindSnapshots(entries);
		const latest = snapshots.at(-1);
		if (latest && latest.messageId === messageId && latest.files[filePath] !== undefined) return;
		const blobsDir = rewindBlobsDir(agentDir);
		let disk: DiskFile | null;
		try {
			disk = await readDiskFile(filePath);
		} catch {
			return; // Unreadable path (directory, permissions) — leave untracked.
		}
		const ref = await refForDiskFile(disk, blobsDir);
		const baseFiles =
			latest && latest.messageId === messageId ? { ...latest.files } : await captureTrackedFiles(entries, agentDir);
		append({ messageId, files: { ...baseFiles, [filePath]: ref } });
	});
}

function countLines(value: string): number {
	if (value === "") return 0;
	const lines = value.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

function isBinary(content: Buffer | null): boolean {
	return content?.includes(0) ?? false;
}

/**
 * Diff stats for restoring every tracked file to the state at `messageId`.
 * Returns undefined when no snapshot exists for the message.
 */
export async function computeRewindDiffStats(
	entries: readonly SessionEntry[],
	messageId: string,
	agentDir?: string,
): Promise<RewindDiffStats | undefined> {
	if (!isFileCheckpointingEnabled()) return undefined;
	const snapshots = readRewindSnapshots(entries);
	const target = findRewindSnapshot(snapshots, messageId);
	if (!target) return undefined;
	const blobsDir = rewindBlobsDir(agentDir);
	const files: RewindFileStats[] = [];
	let insertions = 0;
	let deletions = 0;
	for (const filePath of collectTrackedPaths(snapshots)) {
		const ref = resolveTargetRef(snapshots, target, filePath);
		if (!ref) continue;
		try {
			const current = await readDiskFile(filePath);
			let targetContent: Buffer | null;
			if (ref.backup === null) {
				targetContent = null;
			} else {
				const blob = await readBlob(blobsDir, ref.backup);
				if (blob === undefined) continue; // Missing backup — cannot restore.
				targetContent = blob;
			}
			if (current === null && targetContent === null) continue;
			if (current && targetContent && current.content.equals(targetContent)) continue;
			let fileInsertions = 0;
			let fileDeletions = 0;
			if (!isBinary(current?.content ?? null) && !isBinary(targetContent)) {
				const before = current ? current.content.toString("utf8") : "";
				const after = targetContent ? targetContent.toString("utf8") : "";
				for (const part of diffLines(before, after)) {
					if (part.added) fileInsertions += countLines(part.value);
					else if (part.removed) fileDeletions += countLines(part.value);
				}
			}
			files.push({
				filePath,
				insertions: fileInsertions,
				deletions: fileDeletions,
				willCreate: current === null && targetContent !== null,
				willDelete: targetContent === null && current !== null,
			});
			insertions += fileInsertions;
			deletions += fileDeletions;
		} catch {
			// Unreadable current file: skip it in the preview; restore reports the failure.
		}
	}
	return { files, insertions, deletions };
}

/**
 * Restores every tracked file to the state recorded for `messageId`.
 * Files created after the snapshot are removed; deleted ones are recreated
 * from the blob store; unchanged files are untouched. Serialized per agent dir.
 */
export function restoreRewindSnapshot(
	getEntries: () => readonly SessionEntry[],
	messageId: string,
	agentDir?: string,
): Promise<RewindRestoreResult> {
	if (!isFileCheckpointingEnabled()) {
		return Promise.resolve({ snapshotFound: false, filesChanged: [] });
	}
	const key = rewindBlobsDir(agentDir);
	return enqueueRewindTask(key, async () => {
		const entries = getEntries();
		const snapshots = readRewindSnapshots(entries);
		const target = findRewindSnapshot(snapshots, messageId);
		if (!target) return { snapshotFound: false, filesChanged: [] };
		const blobsDir = rewindBlobsDir(agentDir);
		const filesChanged: string[] = [];
		for (const filePath of collectTrackedPaths(snapshots)) {
			const ref = resolveTargetRef(snapshots, target, filePath);
			if (!ref) continue;
			try {
				const current = await readDiskFile(filePath);
				if (ref.backup === null) {
					if (current === null) continue;
					await unlink(filePath);
					filesChanged.push(filePath);
					continue;
				}
				const targetContent = await readBlob(blobsDir, ref.backup);
				if (targetContent === undefined) {
					throw new Error("backup file is missing");
				}
				if (current?.content.equals(targetContent)) continue;
				await mkdir(dirname(filePath), { recursive: true });
				if (current) {
					// Make a read-only file writable for the replace, then restore its bits.
					try {
						await chmod(filePath, (ref.mode ?? current.mode) | 0o200);
					} catch {
						// Best effort; writeFile reports a real permission failure below.
					}
				}
				await writeFile(filePath, targetContent);
				if (ref.mode !== undefined) {
					try {
						await chmod(filePath, ref.mode);
					} catch {
						// Mode restore is best effort (e.g. network filesystems).
					}
				}
				filesChanged.push(filePath);
			} catch (error) {
				throw new Error(`Failed to restore ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return { snapshotFound: true, filesChanged };
	});
}
