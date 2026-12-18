import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { readZipListing } from "../../src/compaction/zip.ts";
import { buildZip } from "./zip-fixture.ts";

describe("readZipListing", () => {
	it("counts files and directories and sums both size columns", () => {
		const listing = readZipListing(
			buildZip([
				{ path: "images/", size: 0 },
				{ path: "images/logo.png", size: 1024 },
				{ path: "docs/readme.md", size: 256 },
			]),
		);
		assert.ok(listing);
		assert.equal(listing.totalEntries, 3);
		assert.equal(listing.totalFiles, 2);
		assert.equal(listing.totalDirectories, 1);
		assert.equal(listing.compressedSize, 640);
		assert.equal(listing.uncompressedSize, 1280);
		assert.deepEqual(
			listing.entries.map((entry) => [entry.path, entry.directory]),
			[
				["images/", true],
				["images/logo.png", false],
				["docs/readme.md", false],
			],
		);
	});

	it("reports encryption from the general purpose flag", () => {
		const plain = readZipListing(buildZip([{ path: "a.txt", size: 1 }]));
		const encrypted = readZipListing(buildZip([{ path: "a.txt", size: 1, encrypted: true }]));
		assert.equal(plain?.encrypted, false);
		assert.equal(encrypted?.encrypted, true);
	});

	it("rejects a buffer whose directory does not match its declared entry count", () => {
		assert.equal(readZipListing(buildZip([{ path: "a.txt", size: 1 }], 3)), undefined);
	});

	it("rejects a buffer with no end record", () => {
		assert.equal(readZipListing(Buffer.from("not a zip at all, just prose")), undefined);
	});

	it("rejects an archive that declares ZIP64 offsets", () => {
		const zip = buildZip([{ path: "a.txt", size: 1 }]);
		const eocd = zip.length - 22;
		const zip64 = Buffer.from(zip);
		zip64.writeUInt32LE(0xffff_ffff, eocd + 16);
		assert.equal(readZipListing(zip64), undefined);
	});
});
