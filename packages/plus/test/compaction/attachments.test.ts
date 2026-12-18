import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	ATTACHMENT_KIND_ORDER,
	buildAttachmentPrompt,
	buildAttachmentsSection,
	parseAttachmentManifests,
	planAttachments,
} from "../../src/compaction/attachments.ts";
import { buildZip } from "./zip-fixture.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "plus-attachments-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function userAttachment(path: string, body: string) {
	return {
		role: "user" as const,
		content: [{ type: "text" as const, text: `<file name="${path}">\n${body}\n</file>` }],
		timestamp: 0,
	};
}

function userText(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 0 };
}

describe("planAttachments", () => {
	it("reads a text attachment from disk, which supersedes the transcript copy", () => {
		const path = join(dir, "spec.md");
		writeFileSync(path, "# Spec\ncurrent body");
		const plan = planAttachments([userAttachment(path, "# Spec\nstale body")], false);

		assert.equal(plan.entries.length, 1);
		assert.equal(plan.entries[0].kind, "text");
		assert.ok(plan.entries[0].text.includes("current body"));
		assert.equal(plan.entries[0].size, path.length > 0 ? Buffer.from("# Spec\ncurrent body").length : undefined);
	});

	it("keeps the transcript copy when the file is gone", () => {
		const plan = planAttachments([userAttachment(join(dir, "gone.md"), "transcript body")], false);
		assert.equal(plan.entries[0].kind, "text");
		assert.equal(plan.entries[0].text, "transcript body");
		assert.equal(plan.entries[0].size, undefined);
	});

	it("lists a zip's entries instead of its bytes", () => {
		const path = join(dir, "assets.zip");
		writeFileSync(
			path,
			buildZip([
				{ path: "images/", size: 0 },
				{ path: "images/logo.png", size: 1024 },
			]),
		);
		const plan = planAttachments([userAttachment(path, "binary junk")], false);
		const { prompt } = buildAttachmentPrompt(plan);

		assert.equal(plan.entries[0].kind, "archive");
		assert.equal(plan.entries[0].listing?.totalFiles, 1);
		assert.ok(prompt.includes('<totals entries="2" files="1" directories="1"'), "the totals are handed over");
		assert.ok(prompt.includes("images/logo.png 1024"), "and the entries themselves");
		assert.ok(!prompt.includes("binary junk"), "never the archive bytes the transcript held");
	});

	it("reads image bytes only for a model that takes images", () => {
		const path = join(dir, "shot.png");
		writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		const messages = [userText(`see ${path} for the layout`)];

		const vision = planAttachments(messages, true);
		assert.equal(vision.entries[0].kind, "image");
		assert.equal(vision.entries[0].image?.mimeType, "image/png");

		const textOnly = planAttachments(messages, false);
		assert.equal(textOnly.entries[0].image, undefined);
		assert.ok(buildAttachmentPrompt(textOnly).prompt.includes('pixels="unavailable"'));
	});

	it("classifies an empty attachment of unknown type as binary", () => {
		const plan = planAttachments([userAttachment(join(dir, "blob.dat"), "")], false);
		assert.equal(plan.entries[0].kind, "binary");
	});

	it("hands a generic file its signature, checksum and timestamps", () => {
		const path = join(dir, "blob.dat");
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
		writeFileSync(path, bytes);
		const plan = planAttachments([userAttachment(path, "junk")], false);
		const { prompt } = buildAttachmentPrompt(plan);

		assert.equal(plan.entries[0].kind, "binary", "a text body does not make binary bytes a document");
		assert.ok(prompt.includes("<facts>"), "the facts ride with the attachment");
		assert.ok(prompt.includes('extension: ".dat"'));
		assert.ok(prompt.includes('mime_type: "image/png"'), "read from the signature, not the name");
		assert.ok(prompt.includes('signature_ascii: ".PNG....."'), "the head reads at a glance");
		assert.ok(prompt.includes(`sha256: "${createHash("sha256").update(bytes).digest("hex")}"`));
		assert.match(prompt, /modified: \d{4}-\d{2}-\d{2}T/, "when the file was written");
	});

	it("counts pasted images without a path as unreloadable", () => {
		const plan = planAttachments(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "what is this?" },
						{ type: "image", data: "AAAA", mimeType: "image/png" },
					],
					timestamp: 0,
				},
			],
			true,
		);
		assert.equal(plan.entries.length, 0);
		assert.equal(plan.pathlessImages, 1);
		assert.ok(buildAttachmentsSection(plan, new Map()).includes("without a recorded path"));
	});
});

describe("buildAttachmentPrompt", () => {
	it("states one outline per kind, in recognition order", () => {
		const { prompt } = buildAttachmentPrompt({ entries: [], dropped: 0, pathlessImages: 0 });
		assert.deepEqual([...ATTACHMENT_KIND_ORDER], ["image", "archive", "text", "binary"]);
		const offsets = ATTACHMENT_KIND_ORDER.map((kind) => prompt.indexOf(`<outline kind="${kind}">`));
		assert.ok(
			offsets.every((offset) => offset >= 0),
			"every kind has an outline",
		);
		assert.deepEqual(
			[...offsets].sort((a, b) => a - b),
			offsets,
			"stated in the same order",
		);
	});
});

describe("parseAttachmentManifests", () => {
	it("keeps only manifests for known paths, first answer wins", () => {
		const text = [
			'<manifest location="/a.md">',
			"first: true",
			"</manifest>",
			'<manifest location="/a.md">',
			"second: true",
			"</manifest>",
			'<manifest location="/b.md">',
			"unknown: true",
			"</manifest>",
		].join("\n");
		const manifests = parseAttachmentManifests(text, new Set(["/a.md"]));

		assert.deepEqual([...manifests.keys()], ["/a.md"]);
		assert.ok(manifests.get("/a.md")?.includes("first: true"));
	});
});

describe("buildAttachmentsSection", () => {
	it("falls back to the metadata of a generic file the model skipped", () => {
		const path = join(dir, "blob.dat");
		writeFileSync(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
		const section = buildAttachmentsSection(planAttachments([userAttachment(path, "junk")], false), new Map());

		assert.ok(section.includes("(no manifest; metadata)"), "the entry is labelled as metadata only");
		assert.ok(section.includes('mime_type: "application/zip"'), "with what the bytes said");
	});

	it("omits the section when nothing was attached", () => {
		assert.equal(buildAttachmentsSection({ entries: [], dropped: 0, pathlessImages: 0 }, new Map()), "");
	});

	it("names every entry and the ones it dropped", () => {
		const plan = planAttachments(
			[userAttachment(join(dir, "one.md"), "one"), userAttachment(join(dir, "two.png"), "")],
			false,
		);
		const section = buildAttachmentsSection({ ...plan, dropped: 3, pathlessImages: 1 }, new Map());

		assert.ok(section.includes("- `/"), "the paths are listed");
		assert.ok(section.includes("3 older attachments omitted"));
		assert.ok(section.includes("1 image attachment without a recorded path"));
		assert.ok(section.includes("(text document)"));
		assert.ok(section.includes("(image)"));
	});
});
