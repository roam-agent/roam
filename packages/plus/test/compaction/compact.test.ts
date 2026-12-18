/**
 * Tests for plus/src/compaction/compact.ts — Claude Code-style full-conversation
 * compaction. Uses a fake streamFn (faux provider, no real APIs) injected through
 * pi's existing streamFn seam; upstream completeSummarization calls it directly.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model, TranscriptContext, Usage } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { CompactionPreparation } from "../../../coding-agent/src/core/compaction/compaction.ts";
import { compact, generateSummaryWithUsage } from "../../src/compaction/compact.ts";
import { isAutoCompactBreakerTripped, resetAutoCompactBreaker } from "../../src/context/detection.ts";
import { hasNoReasoning } from "../../src/reasoning/effort.ts";

const MODEL = {
	id: "faux-1",
	name: "Faux One",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "http://localhost:1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
} as unknown as Model<any>;

function userMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1_700_000_000_000 } as AgentMessage;
}

function assistantMessage(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: { input: 10, output: 20, total: 30 } as unknown as Usage,
		stopReason,
		timestamp: 1_700_000_000_001,
	};
}

/** Assistant message with a read tool call at the given timestamp (recency source for re-injection). */
function assistantReadCall(path: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: `call-${path}`, name: "read", arguments: { path } }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: { input: 10, output: 20, total: 30 } as unknown as Usage,
		stopReason: "toolCall",
		timestamp,
	} as unknown as AssistantMessage;
}

/** Tool result for the given tool; isError marks a failed call. */
function toolResultMessage(toolName: string, text: string, isError = false): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${toolName}`,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: 1_700_000_000_002,
	} as unknown as AgentMessage;
}

const SUMMARY_TEXT =
	"<analysis>scratchpad</analysis>\n\n<summary>\n1. Primary Request and Intent:\n   Do the work.\n</summary>";

interface RecordedCall {
	context: TranscriptContext;
	options: Record<string, unknown>;
}

/** Fake streamFn: replays queued outcomes (message or thrown error) and records calls. */
function fakeStreamFn(outcomes: Array<AssistantMessage | Error>, calls: RecordedCall[]) {
	return (async (_model: Model<any>, context: TranscriptContext, options?: Record<string, unknown>) => {
		calls.push({ context, options: options ?? {} });
		const outcome = outcomes.shift();
		if (!outcome) throw new Error("fake streamFn ran out of queued outcomes");
		if (outcome instanceof Error) throw outcome;
		return { result: async () => outcome } as unknown as ReturnType<StreamFn> extends Promise<infer R> ? R : never;
	}) as unknown as StreamFn;
}

function preparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "entry-keep-me",
		messagesToSummarize: [
			userMessage("first request"),
			assistantMessage("first reply"),
			userMessage("second request"),
			assistantMessage("second reply"),
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 42,
		previousSummary: undefined,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		...overrides,
	};
}

/** Extract the full text of the recorded request for substring assertions. */
function requestText(call: RecordedCall): string {
	return call.context.messages.map((m) => ("content" in m ? contentText(m.content as never, "") : "")).join("\n");
}

beforeEach(() => {
	resetAutoCompactBreaker();
	delete process.env.PI_DISABLE_COMPACT;
});

afterEach(() => {
	delete process.env.PI_DISABLE_COMPACT;
});

describe("compact", () => {
	it("returns the formatted summary, keeps the cut point, and reports usage", async () => {
		const calls: RecordedCall[] = [];
		const result = await compact(
			preparation(),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		assert.ok(!result.summary.includes("<analysis>"));
		assert.ok(!result.summary.includes("scratchpad"));
		assert.ok(result.summary.startsWith("Summary:"));
		assert.equal(result.firstKeptEntryId, "entry-keep-me");
		assert.equal(result.tokensBefore, 42);
		assert.deepEqual(result.usage, { input: 10, output: 20, total: 30 });
		assert.equal(calls.length, 1);
	});

	it("sends the whole conversation plus the CC compact prompt to the model", async () => {
		const calls: RecordedCall[] = [];
		await compact(
			preparation(),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		const prompt = requestText(calls[0]);
		assert.ok(prompt.includes("<conversation>"));
		assert.ok(prompt.includes("first request"));
		assert.ok(prompt.includes("Primary Request and Intent"));
		assert.ok(prompt.includes("Do NOT call any tools"));
	});

	it("appends file-ops trailer and re-injects recently read files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const readFile = join(dir, "read.ts");
		writeFileSync(readFile, "export const x = 1;\n");

		const prep = preparation({
			messagesToSummarize: [
				userMessage("first request"),
				assistantReadCall(readFile, 1_700_000_000_002),
				userMessage("second request"),
				assistantMessage("first reply"),
			],
			fileOps: { read: new Set([readFile]), written: new Set([join(dir, "out.ts")]), edited: new Set() },
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		assert.ok(result.summary.includes("<read-files>"));
		assert.ok(result.summary.includes("<modified-files>"));
		assert.ok(result.summary.includes("Recently Read Files (post-compact context)"));
		assert.ok(result.summary.includes("export const x = 1;"));
		assert.deepEqual(result.details, {
			readFiles: [readFile],
			modifiedFiles: [join(dir, "out.ts")],
			recompaction: {
				isRecompactionInChain: false,
				turnsSincePreviousCompact: 2,
				previousTokensBefore: undefined,
				willRetriggerNextTurn: false,
			},
		});
	});

	it("re-injects the 5 most recently read text files, newest first (CC cap)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		// 8 text files + a Dockerfile read in ascending timestamp order: only the
		// 5 newest candidates (CC's POST_COMPACT_MAX_FILES_TO_RESTORE) get excerpts.
		const textFiles = Array.from({ length: 8 }, (_, i) => {
			const file = join(dir, `note${i}.ts`);
			writeFileSync(file, `export const note${i} = ${i};\n`);
			return file;
		});
		// Extensionless text re-enters via the NUL-byte sniff; read last (newest).
		const dockerfile = join(dir, "Dockerfile");
		writeFileSync(dockerfile, "FROM node:22\n");
		// Non-whitelisted extension with no NUL bytes: only the extension gate rejects it.
		const blobFile = join(dir, "blob.data");
		writeFileSync(blobFile, Buffer.from([0x01, 0x02, 0x03, 0xff]));
		const imageFile = join(dir, "shot.png");
		writeFileSync(imageFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));

		// Read order: note0 .. note7, blob, image, Dockerfile (newest last).
		let ts = 1_700_000_000_000;
		const readMessages = [...textFiles, blobFile, imageFile, dockerfile].map((file) => assistantReadCall(file, ts++));
		const readFiles = [...textFiles, dockerfile, imageFile, blobFile];
		const prep = preparation({
			messagesToSummarize: [userMessage("first request"), ...readMessages, assistantMessage("done")],
			fileOps: { read: new Set(readFiles), written: new Set(), edited: new Set() },
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		// Slots (newest first, skipped binaries don't consume one):
		// Dockerfile, note7, note6, note5, note4.
		assert.ok(result.summary.includes(`### \`${dockerfile}\``));
		for (const i of [7, 6, 5, 4]) {
			assert.ok(result.summary.includes(`### \`${textFiles[i]}\``), `note${i} should be injected`);
			assert.ok(result.summary.includes(`export const note${i} = ${i};`));
		}
		for (const i of [3, 2, 1, 0]) {
			assert.ok(!result.summary.includes(`### \`${textFiles[i]}\``), `note${i} is past the 5-file cap`);
		}
		// No excerpt appendix for binaries (the <read-files> path list still names them).
		assert.ok(!result.summary.includes(`### \`${imageFile}\``));
		assert.ok(!result.summary.includes(`### \`${blobFile}\``));
		assert.ok(result.summary.includes("<read-files>"));
		assert.deepEqual((result.details as { readFiles: string[] }).readFiles, [...readFiles].sort());
	});

	it("replaces a file over the per-file token cap with CC's reference note, consuming a slot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const smallFile = join(dir, "small.ts");
		writeFileSync(smallFile, "export const small = 1;\n");
		// Over CC's POST_COMPACT_MAX_TOKENS_PER_FILE (5000 tokens ~ 20000 chars).
		const bigFile = join(dir, "big.ts");
		const bigBody = `${Array.from({ length: 900 }, (_, i) => `export const line${i} = ${i};`).join("\n")}\n`;
		writeFileSync(bigFile, `// BIG_HEAD\n${bigBody}// BIG_TAIL\n`);
		assert.ok(bigBody.length > 20_000);

		const prep = preparation({
			messagesToSummarize: [
				userMessage("first request"),
				assistantReadCall(smallFile, 1_700_000_000_000),
				assistantReadCall(bigFile, 1_700_000_001_000),
				assistantMessage("done"),
			],
			fileOps: { read: new Set([smallFile, bigFile]), written: new Set(), edited: new Set() },
		});
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], []),
		);

		// CC's compact_file_reference: the path, never a partial excerpt.
		assert.ok(result.summary.includes(`### \`${bigFile}\``));
		assert.ok(result.summary.includes(`Note: ${bigFile} was read before the last conversation was summarized`));
		assert.ok(result.summary.includes("Use the read tool if you need to access it."));
		assert.ok(!result.summary.includes("BIG_HEAD"), "no head slice of an over-cap file");
		assert.ok(!result.summary.includes("BIG_TAIL"));
		assert.ok(!result.summary.includes("… [truncated]"), "no truncation marker: the file is referenced, not cut");
		// The reference still consumes one of the 5 restore slots.
		assert.ok(result.summary.includes(`### \`${smallFile}\``));
		assert.ok(result.summary.includes("export const small = 1;"));
	});

	it("counts nested (codemode) read calls toward re-injection and skips files later modified", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const nestedFile = join(dir, "nested.ts");
		writeFileSync(nestedFile, "export const nested = true;\n");
		const directFile = join(dir, "direct.ts");
		writeFileSync(directFile, "export const direct = true;\n");
		const modifiedFile = join(dir, "changed.ts");
		writeFileSync(modifiedFile, "export const changed = 1;\n");

		// A script result records its inner read calls on nestedCalls, like
		// extractFileOpsFromMessage does for fileOps.
		const scriptResult = {
			role: "toolResult",
			toolCallId: "call-script",
			toolName: "bash",
			content: [{ type: "text", text: "ran script" }],
			isError: false,
			timestamp: 1_700_000_000_002,
			nestedCalls: { calls: [{ name: "read", arguments: { path: nestedFile } }] },
		} as unknown as AgentMessage;

		const prep = preparation({
			messagesToSummarize: [
				userMessage("first request"),
				assistantReadCall(directFile, 1_700_000_000_003),
				userMessage("second request"),
				scriptResult,
				assistantReadCall(modifiedFile, 1_700_000_000_004),
				assistantMessage("done"),
			],
			fileOps: {
				read: new Set([nestedFile, directFile, modifiedFile]),
				written: new Set(),
				edited: new Set([modifiedFile]),
			},
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		assert.ok(result.summary.includes(`### \`${nestedFile}\``));
		assert.ok(result.summary.includes("export const nested = true;"));
		assert.ok(result.summary.includes(`### \`${directFile}\``));
		// Modified files land in the trailer list but never get re-injected.
		assert.ok(!result.summary.includes(`### \`${modifiedFile}\``));
		assert.ok(result.summary.includes("<modified-files>"));
	});

	it("skips a skill whose file is gone, dropping it from the recap list", async () => {
		const missing = join(tmpdir(), "plus-compact-no-such-dir", "SKILL.md");
		const prep = preparation({
			previousSummary: `- skill-recap \`test-skill\` (\`${missing}\`)`,
			messagesToSummarize: [userMessage("keep going")],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		assert.ok(!result.summary.includes("test-skill"), "the removed skill is not carried forward");
		assert.ok(!result.summary.includes("Skills (post-compact context)"));
	});

	it("writes a manifest for a first-use skill instead of its body", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n\nDo the skill thing.\n");
		const prep = preparation({
			messagesToSummarize: [
				userMessage(`<skill name="test-skill" location="${skillFile}">\nold transcript copy\n</skill>`),
				assistantMessage("used the skill"),
			],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn(
				[
					assistantMessage(SUMMARY_TEXT),
					assistantMessage(
						`<manifest location="${skillFile}">\nname: test-skill\ndescription: Does the skill thing.\ncapabilities: does the thing · reports back\nactivation: the user asks for the thing\n</manifest>`,
					),
				],
				calls,
			),
		);

		assert.equal(calls.length, 2, "one summary call, one profiling call");
		assert.ok(requestText(calls[1]).includes("# Skill body"), "the definition is handed to the profiler");
		assert.ok(!requestText(calls[1]).includes("old transcript copy"), "from disk, not from the transcript copy");

		assert.ok(result.summary.includes("Skills (post-compact context)"));
		assert.ok(result.summary.includes(`### skill-profile \`test-skill\` (\`${skillFile}\`)`));
		assert.ok(result.summary.includes("activation: the user asks for the thing"));
		assert.ok(!result.summary.includes("Do the skill thing."), "the manifest replaces the body");
		assert.ok(!result.summary.includes("old transcript copy"));
		assert.ok(!result.summary.includes("- skill-recap "), "a profiled skill is not also a pointer line");
	});

	it("falls back to a recap line when the profiler returns no manifest", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n");
		const prep = preparation({
			messagesToSummarize: [
				userMessage(`<skill name="test-skill" location="${skillFile}">\ncopy\n</skill>`),
				assistantMessage("used the skill"),
			],
		});
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT), assistantMessage("nothing to report")], []),
		);

		assert.ok(result.summary.includes(`- skill-recap \`test-skill\` (\`${skillFile}\`)`));
		assert.ok(!result.summary.includes("skill-profile"));
	});

	it("a failed profiling call leaves the summary intact", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n");
		const prep = preparation({
			messagesToSummarize: [
				userMessage(`<skill name="test-skill" location="${skillFile}">\ncopy\n</skill>`),
				assistantMessage("used the skill"),
			],
		});
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT), new Error("profiler exploded")], []),
		);

		assert.ok(result.summary.includes("Do the work."), "the summary survives the failure");
		assert.ok(!result.summary.includes("profiler exploded"));
		assert.ok(result.summary.includes(`- skill-recap \`test-skill\` (\`${skillFile}\`)`));
	});

	it("keeps the 5 most recently used skills and drops the earliest", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const files = Array.from({ length: 7 }, (_, index) => {
			const file = join(dir, `skill-${index}.md`);
			writeFileSync(file, `# Skill ${index}\n`);
			return file;
		});
		const prep = preparation({
			messagesToSummarize: [
				userMessage(
					files
						.map((file, index) => `<skill name="skill-${index}" location="${file}">\ncopy\n</skill>`)
						.join("\n"),
				),
				assistantMessage("used them"),
			],
		});
		const calls: RecordedCall[] = [];
		// The profiler answers for the five it was asked about; anything else would be ignored.
		const manifests = files
			.slice(2)
			.map(
				(file, index) =>
					`<manifest location="${file}">\nname: skill-${index + 2}\nactivation: needs skill ${index + 2}\n</manifest>`,
			)
			.join("\n");
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT), assistantMessage(manifests)], calls),
		);

		assert.ok(result.summary.includes("the 5 most recently used, oldest dropped"));
		assert.equal((result.summary.match(/### skill-profile /g) ?? []).length, 5, "five entries, no more");
		assert.ok(result.summary.includes("skill-6`"), "the newest use is kept");
		assert.ok(!result.summary.includes("skill-0`"), "the earliest use is dropped");
		assert.ok(!result.summary.includes("skill-1`"), "…along with the second earliest");
		assert.ok(!requestText(calls[1]).includes("Skill 0"), "a dropped skill is not even profiled");
		assert.ok(
			result.summary.includes("- 2 older skills omitted: the recap keeps the 5 most recently used"),
			"the section says what it left out and why",
		);
	});

	it("dumps the body when an already-recapped skill gets no usable manifest", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n\nDo the skill thing.\n");
		const prep = preparation({
			// The previous summary already lists the skill, and its invocation scrolled out
			// of the summarized region — the recap line is the only trace left.
			previousSummary: `The user used a skill.\n\n- skill-recap \`test-skill\` (\`${skillFile}\`)`,
			messagesToSummarize: [userMessage("keep going"), assistantMessage("more work")],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			// A manifest that never closes (output cut at the cap) must not be half-used.
			fakeStreamFn(
				[assistantMessage(SUMMARY_TEXT), assistantMessage(`<manifest location="${skillFile}">\nname: test-skill`)],
				calls,
			),
		);

		assert.ok(result.summary.includes(`### skill-dump \`test-skill\` (\`${skillFile}\`)`));
		assert.ok(result.summary.includes("Do the skill thing."), "content is re-read from disk");
		assert.ok(
			!result.summary.includes(`- skill-recap \`test-skill\``),
			"a skill the summary already carried is not a bare pointer",
		);
		assert.ok(!result.summary.includes("name: test-skill"), "no half a manifest");
	});

	it("ignores a manifest for a skill it was not asked about", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n");
		const prep = preparation({
			previousSummary: `- skill-dump \`test-skill\` (\`${skillFile}\`)\n\nold body`,
			messagesToSummarize: [userMessage("keep going"), assistantMessage("more work")],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			// A previous dump is a use the summary already carried, so it is asked about
			// again — but this answer names some other file, which must not be attached.
			fakeStreamFn(
				[
					assistantMessage(SUMMARY_TEXT),
					assistantMessage('<manifest location="/nope/SKILL.md">\nname: invented\nactivation: never\n</manifest>'),
				],
				calls,
			),
		);

		assert.ok(!result.summary.includes("invented"), "an unrequested manifest is dropped");
		assert.ok(result.summary.includes(`### skill-dump \`test-skill\` (\`${skillFile}\`)`));
		assert.ok(!result.summary.includes("old body"), "the body comes from disk, not from the old summary");
	});

	it("cuts the definition handed to the profiler at 1.5k tokens", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "y".repeat(10_000));
		const prep = preparation({
			previousSummary: `- skill-recap \`test-skill\` (\`${skillFile}\`)`,
			messagesToSummarize: [userMessage("keep going"), assistantMessage("more work")],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn(
				[
					assistantMessage(SUMMARY_TEXT),
					assistantMessage(
						`<manifest location="${skillFile}">\nname: test-skill\nactivation: always\n</manifest>`,
					),
				],
				calls,
			),
		);

		assert.ok(requestText(calls[1]).includes("y".repeat(6_000)), "the first 1.5k tokens are handed over");
		assert.ok(!requestText(calls[1]).includes("y".repeat(6_001)), "the rest is cut");
		assert.ok(requestText(calls[1]).includes("[... skill content truncated for compaction ...]"));
		assert.ok(result.summary.includes("activation: always"));
		assert.ok(!result.summary.includes("y".repeat(100)), "the definition itself stays out of the summary");
	});

	it("counts a skill loaded through the skill tool as a use", async () => {
		const dir = mkdtempSync(join(tmpdir(), "plus-compact-"));
		const skillFile = join(dir, "SKILL.md");
		writeFileSync(skillFile, "# Skill body\n");
		const prep = preparation({
			messagesToSummarize: [
				userMessage("reload the skill"),
				assistantMessage("loading"),
				toolResultMessage("skill", `Skill: loaded-skill at ${skillFile}\n\nbody`),
			],
		});
		const calls: RecordedCall[] = [];
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT), assistantMessage("no manifests")], calls),
		);

		assert.ok(result.summary.includes(`- skill-recap \`loaded-skill\` (\`${skillFile}\`)`));
	});

	it("recaps attachments with a manifest the model writes from the content", async () => {
		const prep = preparation({
			messagesToSummarize: [
				userMessage(`look at <file name="/tmp/spec.md">\n# Spec\nthe spec body\n</file> and /tmp/clip.png`),
				assistantMessage("read them"),
			],
		});
		const calls: RecordedCall[] = [];
		const manifest = [
			'<manifest location="/tmp/spec.md">',
			'version: "1.0"',
			"file:",
			'  name: "spec.md"',
			'  type: "text"',
			"document:",
			'  title: "Spec"',
			"  overview: >",
			"    The spec for the work.",
			"</manifest>",
		].join("\n");
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT), assistantMessage(manifest)], calls),
		);

		assert.equal(calls.length, 2, "the summary and the manifests are two calls");
		assert.ok(requestText(calls[1]).includes("the spec body"), "the model reads the attached content");
		assert.ok(requestText(calls[1]).includes('kind="image"'), "the image is recapped too, from its metadata");
		assert.ok(result.summary.includes("Attachments (post-compact context)"));
		assert.ok(result.summary.includes("- `/tmp/spec.md` (text document)"));
		assert.ok(result.summary.includes("- `/tmp/clip.png` (image)"));
		assert.ok(result.summary.includes("### attachment `/tmp/spec.md`"));
		assert.ok(result.summary.includes('title: "Spec"'), "the manifest replaces the raw body");
		assert.ok(!result.summary.includes("the spec body"), "and the body is not carried as well");
		assert.ok(!result.summary.includes("### attachment `/tmp/clip.png`"), "no manifest, no image block");
	});

	it("falls back to a capped sample when the manifest call fails", async () => {
		const longBody = "x".repeat(43_000);
		const prep = preparation({
			messagesToSummarize: [
				userMessage(
					`<file name="/tmp/long.md">\n${longBody}\n</file>\n<file name="/tmp/shot.png">[Image: hints]</file>`,
				),
			],
		});
		const calls: RecordedCall[] = [];
		// One outcome only: the summary succeeds and the manifest call runs out,
		// which must cost manifests, not the compaction.
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);

		assert.ok(result.summary.includes("1k tokens per attachment"), "the section states the cap it stops at");
		assert.ok(result.summary.includes("### attached file `/tmp/long.md` (no manifest; sample)"));
		assert.ok(result.summary.includes("x".repeat(4_000)), "the first 1k tokens are kept");
		assert.ok(!result.summary.includes("x".repeat(4_001)), "and nothing beyond it");
		assert.ok(result.summary.includes("- `/tmp/shot.png` (image)"));
		assert.ok(!result.summary.includes("[Image: hints]"), "image blocks carry hints, not content");
	});

	it("keeps the 10 most recent attachments and drops the earliest", async () => {
		// Twelve files, 20k chars each: the two oldest leave the section entirely —
		// not listed, not dumped — and the ten that remain are all cut to 1k tokens.
		const paths = Array.from({ length: 12 }, (_, index) => `/tmp/bulk-${index}.md`);
		const prep = preparation({
			messagesToSummarize: [
				userMessage(paths.map((path) => `<file name="${path}">\n${path}${"y".repeat(20_000)}\n</file>`).join("\n")),
			],
		});
		const result = await compact(
			prep,
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], []),
		);

		assert.equal((result.summary.match(/### attached file/g) ?? []).length, 10, "ten samples, no more");
		assert.ok(result.summary.includes("- `/tmp/bulk-11.md` (text document)"), "the newest is kept");
		assert.ok(result.summary.includes("- `/tmp/bulk-2.md` (text document)"), "the tenth-newest is the boundary");
		assert.ok(!result.summary.includes("/tmp/bulk-1.md"), "the eleventh is dropped, path and all");
		assert.ok(!result.summary.includes("/tmp/bulk-0.md"), "…as is the oldest");
		assert.ok(
			result.summary.includes("- 2 older attachments omitted: the recap keeps the 10 most recent"),
			"the section says what it left out and why",
		);
		assert.ok(result.summary.includes("the 10 most recent, oldest dropped"), "and states the limits it follows");
	});

	it("re-injects the active plan file when one exists for the session", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "plus-agent-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const { planFilePathFor } = await import("../../src/extensions/plan/plan-file.ts");
			const sessionId = "compact-test-session";
			writeFileSync(planFilePathFor(sessionId), "# Plan\n\n1. Ship it.\n");

			const calls: RecordedCall[] = [];
			const result = await compact(
				preparation(),
				MODEL,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
				undefined,
				undefined,
				undefined,
				sessionId,
			);

			assert.ok(result.summary.includes("Current Plan (post-compact context)"));
			assert.ok(result.summary.includes("1. Ship it."));
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});

	it("omits the plan section when no plan file exists", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "plus-agent-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const calls: RecordedCall[] = [];
			const result = await compact(
				preparation(),
				MODEL,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
				undefined,
				undefined,
				undefined,
				"session-without-plan",
			);
			assert.ok(!result.summary.includes("Current Plan (post-compact context)"));
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});

	it("records recompaction analytics across compactions of one session", async () => {
		const calls: RecordedCall[] = [];
		const sessionId = "recompact-analytics-session";
		const first = await compact(
			preparation(),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
			undefined,
			undefined,
			undefined,
			sessionId,
		);
		const second = await compact(
			preparation({ previousSummary: "OLD SUMMARY", tokensBefore: 900 }),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
			undefined,
			undefined,
			undefined,
			sessionId,
		);

		const firstDetails = first.details as { recompaction: Record<string, unknown> };
		const secondDetails = second.details as { recompaction: Record<string, unknown> };
		assert.equal(firstDetails.recompaction.isRecompactionInChain, false);
		assert.equal(firstDetails.recompaction.previousTokensBefore, undefined);
		assert.equal(secondDetails.recompaction.isRecompactionInChain, true);
		assert.equal(secondDetails.recompaction.previousTokensBefore, 42);
		assert.equal(typeof second.estimatedTokensAfter, "number");
	});

	it("emits a stderr analytics line when PI_COMPACT_ANALYTICS is set", async () => {
		process.env.PI_COMPACT_ANALYTICS = "1";
		const errors: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		};
		try {
			const calls: RecordedCall[] = [];
			await compact(
				preparation(),
				MODEL,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
				undefined,
				undefined,
				undefined,
				"analytics-stderr-session",
			);
		} finally {
			console.error = original;
			delete process.env.PI_COMPACT_ANALYTICS;
		}
		const line = errors.find((e) => e.includes("[roam/recompact]"));
		assert.ok(line, "expected a [roam/recompact] stderr line");
		assert.ok(line.includes('"isRecompactionInChain":false'));
		assert.ok(line.includes('"turnsSincePreviousCompact":2'));
	});

	it("retries prompt-too-long by dropping the oldest turn, up to 3 retries", async () => {
		const calls: RecordedCall[] = [];
		const ptl = new Error("prompt is too long for this model");
		const outcomes: Array<AssistantMessage | Error> = [ptl, ptl, assistantMessage(SUMMARY_TEXT)];
		const result = await compact(
			preparation(),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn(outcomes, calls),
		);

		assert.equal(calls.length, 3);
		assert.ok(requestText(calls[0]).includes("first request"));
		assert.ok(requestText(calls[1]).includes("second request"));
		assert.ok(!requestText(calls[1]).includes("first request"), "oldest turn should have been dropped");
		assert.ok(!requestText(calls[2]).includes("second request"), "second retry drops the remaining turn");
		assert.ok(result.summary.startsWith("Summary:"));
		assert.equal(isAutoCompactBreakerTripped(), false);
	});

	it("exhausts the PTL retry budget and records one failure for the cycle", async () => {
		const calls: RecordedCall[] = [];
		const ptl = new Error("prompt is too long for this model");
		// 4 messages -> a turn pair is dropped after each retry; the third failure exhausts the budget.
		const outcomes: Array<AssistantMessage | Error> = [ptl, ptl, ptl];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn(outcomes, calls),
				),
			/prompt is too long/,
		);
		assert.equal(calls.length, 3); // initial + 2 retries (conversation is empty after that)
		assert.equal(isAutoCompactBreakerTripped(), false); // one failed cycle = one failure (CC semantics)
	});

	it("trips the circuit breaker after 3 failed compaction cycles", async () => {
		for (let cycle = 0; cycle < 2; cycle++) {
			await assert.rejects(
				() =>
					compact(
						preparation(),
						MODEL,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						fakeStreamFn([new Error("provider exploded")], []),
					),
				/provider exploded/,
			);
			assert.equal(isAutoCompactBreakerTripped(), false);
		}
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn([new Error("provider exploded")], []),
				),
			/provider exploded/,
		);
		assert.equal(isAutoCompactBreakerTripped(), true);
	});

	it("does not retry non-PTL errors; records the failure", async () => {
		const calls: RecordedCall[] = [];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn([new Error("provider exploded")], calls),
				),
			/provider exploded/,
		);
		assert.equal(calls.length, 1);
		// One failed cycle records one failure; the breaker needs three consecutive.
		assert.equal(isAutoCompactBreakerTripped(), false);
	});

	it("throws when PI_DISABLE_COMPACT is set", async () => {
		process.env.PI_DISABLE_COMPACT = "1";
		const calls: RecordedCall[] = [];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn([], calls),
				),
			/PI_DISABLE_COMPACT/,
		);
		assert.equal(calls.length, 0);
	});

	it("throws when there is nothing to compact", async () => {
		const prep = preparation({ messagesToSummarize: [], turnPrefixMessages: [] });
		await assert.rejects(() => compact(prep, MODEL, undefined), /Nothing to compact/);
	});

	it("recovers a summary cut off at the cap by continuing generation", async () => {
		const calls: RecordedCall[] = [];
		const result = await compact(
			preparation(),
			MODEL,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn(
				[
					assistantMessage("<analysis>scratchpad cuts", "length"),
					assistantMessage(
						" off</analysis>\n\n<summary>\n1. Primary Request and Intent:\n   Do the work.\n</summary>",
					),
				],
				calls,
			),
		);
		assert.equal(calls.length, 2);
		assert.ok(result.summary.startsWith("Summary:"));
		assert.ok(result.summary.includes("Do the work."));
		// The continuation replays the accumulated text as an assistant turn and
		// asks the model to pick up mid-sentence.
		const continuation = requestText(calls[1]);
		assert.ok(continuation.includes("<analysis>scratchpad cuts"));
		assert.ok(continuation.includes("Continue it exactly where it stopped"));
		// Usage accumulates across rounds (fake: input 10, output 20, total 30 each).
		assert.deepEqual(result.usage, { input: 20, output: 40, total: 60 });
	});

	it("fails only after the continuation budget is exhausted at the cap", async () => {
		const calls: RecordedCall[] = [];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn(
						[
							assistantMessage("cut one", "length"),
							assistantMessage("cut two", "length"),
							assistantMessage("cut three", "length"),
						],
						calls,
					),
				),
			/incomplete/,
		);
		assert.equal(calls.length, 3); // initial + 2 continuation rounds
	});

	it("does not continue an empty length-limited reply", async () => {
		const calls: RecordedCall[] = [];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn([assistantMessage("", "length")], calls),
				),
			/incomplete/,
		);
		assert.equal(calls.length, 1);
	});

	it("throws when the model reply was aborted mid-generation", async () => {
		const calls: RecordedCall[] = [];
		await assert.rejects(
			() =>
				compact(
					preparation(),
					MODEL,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					fakeStreamFn([assistantMessage("partial", "aborted")], calls),
				),
			/aborted/,
		);
	});

	it("does not count aborted compactions against the circuit breaker", async () => {
		// Cancelling a compaction is user intent, not a compaction defect; three
		// aborted cycles must not trip the breaker and suppress auto-compaction.
		for (let cycle = 0; cycle < 3; cycle++) {
			await assert.rejects(
				() =>
					compact(
						preparation(),
						MODEL,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						fakeStreamFn([assistantMessage("partial", "aborted")], []),
					),
				/aborted/,
			);
		}
		assert.equal(isAutoCompactBreakerTripped(), false);
	});
});

describe("generateSummaryWithUsage", () => {
	it("merges a previous summary via the <previous-summary> instruction", async () => {
		const calls: RecordedCall[] = [];
		await generateSummaryWithUsage(
			[userMessage("hi")],
			MODEL,
			16_384,
			undefined,
			undefined,
			undefined,
			undefined,
			"OLD SUMMARY",
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);
		const prompt = requestText(calls[0]);
		assert.ok(prompt.includes("<previous-summary>\nOLD SUMMARY\n</previous-summary>"));
		assert.ok(prompt.includes("Merge it into your new summary"));
	});

	it("never applies the session thinking level: no reasoning, flagged no-reasoning", async () => {
		const calls: RecordedCall[] = [];
		await generateSummaryWithUsage(
			[userMessage("hi")],
			MODEL,
			16_384,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"high",
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);
		assert.equal("reasoning" in calls[0].options, false);
		assert.equal(hasNoReasoning(calls[0].options), true);
	});

	it("floors the output cap at the 20k summary reservation, clamped by the model", async () => {
		const calls: RecordedCall[] = [];
		// MODEL.maxTokens is 8k: the model's own limit wins.
		await generateSummaryWithUsage(
			[userMessage("hi")],
			MODEL,
			16_384,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);
		assert.equal(calls[0].options.maxTokens, 8_192);
		// A 384k-output model gets the 20k floor instead of 0.8 × 16384 = 13107.
		const bigModel = { ...MODEL, maxTokens: 384_000 } as Model<any>;
		await generateSummaryWithUsage(
			[userMessage("hi")],
			bigModel,
			16_384,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fakeStreamFn([assistantMessage(SUMMARY_TEXT)], calls),
		);
		assert.equal(calls[1].options.maxTokens, 20_000);
	});
});
