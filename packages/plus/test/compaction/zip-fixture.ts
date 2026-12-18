/** A ZIP buffer holding just a central directory and end record — all readZipListing inspects. */
export interface Entry {
	path: string;
	size: number;
	encrypted?: boolean;
}

/** Central directory + end record, which is all the reader inspects. */
export function buildZip(entries: readonly Entry[], declaredCount?: number): Buffer {
	const directory: Buffer[] = [];
	for (const entry of entries) {
		const name = Buffer.from(entry.path, "utf8");
		const header = Buffer.alloc(46);
		header.writeUInt32LE(0x02014b50, 0);
		header.writeUInt16LE(entry.encrypted ? 0x1 : 0x0, 8);
		header.writeUInt32LE(Math.floor(entry.size / 2), 20);
		header.writeUInt32LE(entry.size, 24);
		header.writeUInt16LE(name.length, 28);
		directory.push(header, name);
	}
	const directoryBuffer = Buffer.concat(directory);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(declaredCount ?? entries.length, 10);
	eocd.writeUInt32LE(directoryBuffer.length, 12);
	eocd.writeUInt32LE(0, 16);
	return Buffer.concat([directoryBuffer, eocd]);
}
