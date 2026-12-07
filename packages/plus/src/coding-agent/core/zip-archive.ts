/**
 * Minimal ZIP archive support for `.roam` files: write entries (deflated, or
 * stored when that is smaller) and read them back, without a dependency.
 *
 * Only the subset a session archive needs is produced: no zip64, no encryption,
 * no multi-disk, no entry comments. The reader accepts what other tools write —
 * entry extras, data descriptors — because it takes sizes and checksums from the
 * central directory, which is authoritative, and verifies each entry against them.
 */

import { deflateRawSync, inflateRawSync } from "node:zlib";

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
/** General purpose bit 11: names are UTF-8 rather than cp437. */
const UTF8_NAME_FLAG = 0x0800;
/** General purpose bit 0: the entry is encrypted. */
const ENCRYPTED_FLAG = 0x0001;
const STORED_METHOD = 0;
const DEFLATED_METHOD = 8;
/** 2.0: deflate is understood, which is all this writes and reads. */
const VERSION = 20;
const MAX_COMMENT_BYTES = 0xffff;
const MAX_SIZE = 0xfffffffe;
const END_RECORD_SIZE = 22;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;

/** Raised for an archive that cannot be written (always ours) or read (possibly foreign). */
export class ZipArchiveError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipArchiveError";
	}
}

export interface ZipEntry {
	/** Path inside the archive; `/` separates segments. */
	name: string;
	data: Uint8Array;
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[index] = value >>> 0;
	}
	return table;
})();

/**
 * Builds a ZIP archive holding `entries`, stamping every entry with `modifiedAt`
 * so the same session exports to the same bytes (UTC, second precision).
 */
export function createZipArchive(entries: ZipEntry[], modifiedAt: Date): Uint8Array {
	if (entries.length === 0) {
		throw new ZipArchiveError("An archive needs at least one entry.");
	}
	if (entries.length > 0xffff) {
		throw new ZipArchiveError("Too many entries for a plain ZIP archive.");
	}
	const stamp = dosStamp(modifiedAt);
	const records = entries.map((entry) => {
		const stored = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
		if (stored.length > MAX_SIZE) {
			throw new ZipArchiveError(`Entry "${entry.name}" is too large for a plain ZIP archive.`);
		}
		const deflated = deflateRawSync(stored);
		if (deflated.length >= stored.length) {
			return {
				name: Buffer.from(entry.name, "utf8"),
				stored,
				body: stored,
				method: STORED_METHOD,
				crc: 0,
				offset: 0,
			};
		}
		return {
			name: Buffer.from(entry.name, "utf8"),
			stored,
			body: deflated,
			method: DEFLATED_METHOD,
			crc: 0,
			offset: 0,
		};
	});

	const parts: Buffer[] = [];
	let offset = 0;
	for (const record of records) {
		record.crc = crc32(record.stored);
		record.offset = offset;
		const header = Buffer.alloc(LOCAL_HEADER_SIZE);
		header.writeUInt32LE(LOCAL_FILE_HEADER, 0);
		header.writeUInt16LE(VERSION, 4);
		header.writeUInt16LE(UTF8_NAME_FLAG, 6);
		header.writeUInt16LE(record.method, 8);
		header.writeUInt16LE(stamp.time, 10);
		header.writeUInt16LE(stamp.date, 12);
		header.writeUInt32LE(record.crc, 14);
		header.writeUInt32LE(record.body.length, 18);
		header.writeUInt32LE(record.stored.length, 22);
		header.writeUInt16LE(record.name.length, 26);
		header.writeUInt16LE(0, 28);
		parts.push(header, record.name, record.body);
		offset += LOCAL_HEADER_SIZE + record.name.length + record.body.length;
	}

	const directoryOffset = offset;
	for (const record of records) {
		const header = Buffer.alloc(CENTRAL_HEADER_SIZE);
		header.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0);
		header.writeUInt16LE(VERSION, 4);
		header.writeUInt16LE(VERSION, 6);
		header.writeUInt16LE(UTF8_NAME_FLAG, 8);
		header.writeUInt16LE(record.method, 10);
		header.writeUInt16LE(stamp.time, 12);
		header.writeUInt16LE(stamp.date, 14);
		header.writeUInt32LE(record.crc, 16);
		header.writeUInt32LE(record.body.length, 20);
		header.writeUInt32LE(record.stored.length, 24);
		header.writeUInt16LE(record.name.length, 28);
		header.writeUInt16LE(0, 30);
		header.writeUInt16LE(0, 32);
		header.writeUInt16LE(0, 34);
		header.writeUInt16LE(0, 36);
		header.writeUInt32LE(0, 38);
		header.writeUInt32LE(record.offset, 42);
		parts.push(header, record.name);
		offset += CENTRAL_HEADER_SIZE + record.name.length;
	}

	const end = Buffer.alloc(END_RECORD_SIZE);
	end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(records.length, 8);
	end.writeUInt16LE(records.length, 10);
	end.writeUInt32LE(offset - directoryOffset, 12);
	end.writeUInt32LE(directoryOffset, 16);
	end.writeUInt16LE(0, 20);
	parts.push(end);

	return new Uint8Array(Buffer.concat(parts));
}

/**
 * Reads every entry of a ZIP archive, keyed by name. Each entry is checked against
 * the size and checksum its directory records: `.roam` files arrive from elsewhere,
 * so this is a trust boundary.
 */
export function readZipArchive(bytes: Uint8Array): Map<string, Uint8Array> {
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const end = findEndRecord(view);
	const count = view.readUInt16LE(end + 10);
	const directoryOffset = view.readUInt32LE(end + 16);
	if (count === 0xffff || directoryOffset === 0xffffffff) {
		throw new ZipArchiveError("Zip64 archives are not supported.");
	}

	const entries = new Map<string, Uint8Array>();
	let position = directoryOffset;
	for (let index = 0; index < count; index++) {
		if (position + CENTRAL_HEADER_SIZE > view.length || view.readUInt32LE(position) !== CENTRAL_DIRECTORY_HEADER) {
			throw new ZipArchiveError(`The archive directory is damaged at entry ${index + 1}.`);
		}
		const flags = view.readUInt16LE(position + 8);
		const method = view.readUInt16LE(position + 10);
		const crc = view.readUInt32LE(position + 16);
		const compressedSize = view.readUInt32LE(position + 20);
		const size = view.readUInt32LE(position + 24);
		const nameLength = view.readUInt16LE(position + 28);
		const extraLength = view.readUInt16LE(position + 30);
		const commentLength = view.readUInt16LE(position + 32);
		const localOffset = view.readUInt32LE(position + 42);
		const name = view.toString("utf8", position + CENTRAL_HEADER_SIZE, position + CENTRAL_HEADER_SIZE + nameLength);
		if (flags & ENCRYPTED_FLAG) {
			throw new ZipArchiveError(`Entry "${name}" is encrypted; a .roam archive is not.`);
		}
		if (localOffset + LOCAL_HEADER_SIZE > view.length || view.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
			throw new ZipArchiveError(`Entry "${name}" has no local header.`);
		}
		const dataStart =
			localOffset + LOCAL_HEADER_SIZE + view.readUInt16LE(localOffset + 26) + view.readUInt16LE(localOffset + 28);
		const body = view.subarray(dataStart, dataStart + compressedSize);
		if (body.length !== compressedSize) {
			throw new ZipArchiveError(`Entry "${name}" is truncated.`);
		}
		const data = readEntryBody(name, method, body);
		if (data.length !== size) {
			throw new ZipArchiveError(`Entry "${name}" does not have its recorded size.`);
		}
		if (crc32(data) !== crc) {
			throw new ZipArchiveError(`Entry "${name}" failed its checksum.`);
		}
		entries.set(name, data);
		position += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
	}
	return entries;
}

function readEntryBody(name: string, method: number, body: Buffer): Uint8Array {
	if (method === STORED_METHOD) return new Uint8Array(body);
	if (method !== DEFLATED_METHOD) {
		throw new ZipArchiveError(`Entry "${name}" uses compression method ${method}, which is not supported.`);
	}
	return new Uint8Array(inflateRawSync(body));
}

/** The end-of-central-directory record, found from the tail (only a comment can follow it). */
function findEndRecord(view: Buffer): number {
	const earliest = Math.max(0, view.length - END_RECORD_SIZE - MAX_COMMENT_BYTES);
	for (let index = view.length - END_RECORD_SIZE; index >= earliest; index--) {
		if (view.readUInt32LE(index) !== END_OF_CENTRAL_DIRECTORY) continue;
		if (index + END_RECORD_SIZE + view.readUInt16LE(index + 20) <= view.length) return index;
	}
	throw new ZipArchiveError("This is not a ZIP archive.");
}

/** MS-DOS time and date from `date` in UTC, so an export does not depend on the local zone. */
function dosStamp(date: Date): { time: number; date: number } {
	const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
	return {
		time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
		date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
	};
}

function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (let index = 0; index < data.length; index++) {
		crc = CRC_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
