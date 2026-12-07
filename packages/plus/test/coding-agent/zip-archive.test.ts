/**
 * Tests for the ZIP support `.roam` archives are built on
 * (plus/src/coding-agent/core/zip-archive.ts): entries round-trip, the writer
 * picks store or deflate, entry metadata is deterministic, and a damaged archive
 * is rejected rather than trusted.
 */

import { describe, expect, it } from "vitest";
import { createZipArchive, readZipArchive, ZipArchiveError } from "../../src/coding-agent/core/zip-archive.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STAMP = new Date(Date.UTC(2026, 0, 2, 3, 4, 6));

function archive(entries: Array<[string, string]>, stamp = STAMP): Uint8Array {
	return createZipArchive(
		entries.map(([name, text]) => ({ name, data: encoder.encode(text) })),
		stamp,
	);
}

describe("zip archives", () => {
	it("round-trips entries deflated and stored", () => {
		const repeated = "session line\n".repeat(500);
		const entries = readZipArchive(
			archive([
				["session.jsonl", repeated],
				["small.txt", "hi"],
			]),
		);

		expect([...entries.keys()]).toEqual(["session.jsonl", "small.txt"]);
		expect(decoder.decode(entries.get("session.jsonl"))).toBe(repeated);
		expect(decoder.decode(entries.get("small.txt"))).toBe("hi");
		// Repetitive content compresses; short content is stored as is.
		expect(archive([["session.jsonl", repeated]]).length).toBeLessThan(repeated.length / 4);
	});

	it("is deterministic for the same entries and timestamp", () => {
		expect(
			archive([
				["a.txt", "one"],
				["b.txt", "two"],
			]),
		).toEqual(
			archive([
				["a.txt", "one"],
				["b.txt", "two"],
			]),
		);
		expect(archive([["a.txt", "one"]], new Date(Date.UTC(2026, 0, 2, 3, 4, 8)))).not.toEqual(
			archive([["a.txt", "one"]], new Date(Date.UTC(2026, 0, 2, 3, 4, 10))),
		);
	});

	it("rejects bytes that are not an archive", () => {
		expect(() => readZipArchive(encoder.encode("# Session\n\nnot an archive\n"))).toThrow(/not a ZIP archive/);
		expect(() => readZipArchive(new Uint8Array())).toThrow(ZipArchiveError);
	});

	it("rejects an entry whose data no longer matches its checksum", () => {
		const bytes = archive([["session.jsonl", "the record"]]);
		const stored = bytes.indexOf(encoder.encode("the record")[0]);
		const damaged = Uint8Array.from(bytes);
		damaged[stored + 4] = "X".charCodeAt(0);

		expect(() => readZipArchive(damaged)).toThrow(/failed its checksum/);
	});

	it("rejects an empty archive", () => {
		expect(() => createZipArchive([], STAMP)).toThrow(/at least one entry/);
	});
});
