/**
 * Reads a ZIP archive's central directory: entry paths, their uncompressed
 * sizes, and the totals an archive recap is written from. Nothing is
 * decompressed, so a listing costs one pass over the file's tail plus the
 * directory itself.
 */

export interface ZipEntry {
	path: string;
	/** Uncompressed size in bytes. */
	size: number;
	/** Entry is a directory (its name ends with "/"). */
	directory: boolean;
}

export interface ZipListing {
	/** The first LISTING_ENTRY_CAP entries, in directory order. */
	entries: ZipEntry[];
	totalEntries: number;
	totalFiles: number;
	totalDirectories: number;
	compressedSize: number;
	uncompressedSize: number;
	/** At least one entry is password protected (general purpose flag bit 0). */
	encrypted: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIZE = 22;
const EOCD_MAX_COMMENT = 65_535;
/** Central directory entries kept; the totals still count every entry. */
const LISTING_ENTRY_CAP = 300;

/**
 * The archive's listing, or `undefined` when the buffer is not a readable ZIP
 * (truncated, not a ZIP at all, or ZIP64, whose directory offsets live in a
 * separate record this reader does not follow).
 */
export function readZipListing(buffer: Buffer): ZipListing | undefined {
	const eocd = findEndOfCentralDirectory(buffer);
	if (eocd === undefined) return undefined;

	const totalEntries = buffer.readUInt16LE(eocd + 10);
	const directoryOffset = buffer.readUInt32LE(eocd + 16);
	if (totalEntries === 0xffff || directoryOffset === 0xffff_ffff) return undefined;

	const listing: ZipListing = {
		entries: [],
		totalEntries: 0,
		totalFiles: 0,
		totalDirectories: 0,
		compressedSize: 0,
		uncompressedSize: 0,
		encrypted: false,
	};

	let offset = directoryOffset;
	while (offset + 46 <= buffer.length && buffer.readUInt32LE(offset) === CENTRAL_SIGNATURE) {
		const flags = buffer.readUInt16LE(offset + 8);
		const compressedSize = buffer.readUInt32LE(offset + 20);
		const uncompressedSize = buffer.readUInt32LE(offset + 24);
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		const name = buffer.toString("utf8", offset + 46, Math.min(offset + 46 + nameLength, buffer.length));

		listing.totalEntries++;
		listing.compressedSize += compressedSize;
		listing.uncompressedSize += uncompressedSize;
		if ((flags & 0x1) !== 0) listing.encrypted = true;
		if (name.endsWith("/")) {
			listing.totalDirectories++;
		} else {
			listing.totalFiles++;
		}
		if (listing.entries.length < LISTING_ENTRY_CAP) {
			listing.entries.push({ path: name, size: uncompressedSize, directory: name.endsWith("/") });
		}

		offset += 46 + nameLength + extraLength + commentLength;
	}

	// A directory whose signature never appeared is not readable as ZIP: the
	// offset pointed past the entries, or the buffer was cut short.
	if (listing.totalEntries !== totalEntries) return undefined;
	return listing;
}

/** Offset of the end-of-central-directory record, scanning back over an optional comment. */
function findEndOfCentralDirectory(buffer: Buffer): number | undefined {
	const earliest = Math.max(0, buffer.length - EOCD_SIZE - EOCD_MAX_COMMENT);
	for (let offset = buffer.length - EOCD_SIZE; offset >= earliest; offset--) {
		if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
	}
	return undefined;
}
