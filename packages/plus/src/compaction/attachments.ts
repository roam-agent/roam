/**
 * Post-compact attachment recap: what the user attached earlier, recapped by the
 * compaction model as one manifest per attachment. Every attachment kind — text
 * document, image, archive, any other binary — is one entry in ATTACHMENT_KINDS,
 * which says how the kind is recognised, what material its recap is written from
 * and which outline the model answers. The summary then carries decisions,
 * structure and tags instead of raw bytes, and each entry keeps its path so the
 * agent can reopen the file itself.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, ImageContent, Usage } from "@earendil-works/pi-ai/compat";
import { readZipListing, type ZipListing } from "./zip.ts";

const CHARS_PER_TOKEN = 4;
/** Most-recently attached entries recapped; older ones are counted and dropped. */
export const MAX_ATTACHMENTS = 10;
/** Manifest ceiling per attachment: enough for the outline, small enough to keep 10 knowable. */
export const ATTACHMENT_TOKEN_CAP = 1_000;
const ATTACHMENT_CHAR_CAP = ATTACHMENT_TOKEN_CAP * CHARS_PER_TOKEN;
/** An archive bigger than this is recapped from its metadata alone. */
const ARCHIVE_BYTES_CAP = 128 * 1024 * 1024;
/** Image bytes handed to a vision model; larger images are recapped from metadata. */
const IMAGE_BYTES_CAP = 1_500_000;
/** Listing lines handed to the model; the totals still count every entry. */
const LISTING_LINES_CAP = 200;
/** Bytes read as a signature, as hex and as printable ASCII. */
const SIGNATURE_BYTES = 32;

const FILE_ATTACHMENT_PATTERN = /<file name="([^"]+)">([\s\S]*?)<\/file>/g;
const IMAGE_PATH_TOKEN = /\.(?:png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i;

export type AttachmentKind = "text" | "image" | "archive" | "binary";

export interface AttachmentEntry {
	path: string;
	kind: AttachmentKind;
	/** Bytes on disk, when the file still exists. */
	size: number | undefined;
	/** Head of the content handed to the model: the file on disk, else the transcript copy. */
	text: string;
	listing: ZipListing | undefined;
	/** Base64 image for a vision model; `undefined` for text-only models and unreadable files. */
	image: ImageContent | undefined;
	/** What the kind found in the bytes, as lines for the model. Empty for a kind that reads none. */
	facts: string[];
}

export interface AttachmentPlan {
	entries: AttachmentEntry[];
	/** Attachments past MAX_ATTACHMENTS. */
	dropped: number;
	/** Image blocks with no path: pasted content the agent cannot reload. */
	pathlessImages: number;
}

/**
 * The attachments in the summarized region, most recent last, each with the
 * material its kind's recap reads gathered once. `acceptsImages` decides whether
 * image bytes are read: a text-only model gets metadata instead of pixels.
 */
export function planAttachments(messages: readonly AgentMessage[], acceptsImages: boolean): AttachmentPlan {
	const collected = collectAttachments(messages);
	// Keep the most recent MAX_ATTACHMENTS and drop the earliest: what was read
	// last is what the next window is likeliest to need, and a fixed count keeps
	// the section's size knowable before anything is written.
	const dropped = Math.max(0, collected.attachments.length - MAX_ATTACHMENTS);
	const kept = dropped > 0 ? collected.attachments.slice(dropped) : collected.attachments;
	return {
		entries: kept.map((attachment) => gatherAttachment(attachment, acceptsImages)),
		dropped,
		pathlessImages: collected.pathlessImages,
	};
}

/** The prompt asking for one manifest per attachment, plus image bytes to send after it. */
export function buildAttachmentPrompt(plan: AttachmentPlan): { prompt: string; images: ImageContent[] } {
	const blocks: string[] = [];
	const images: ImageContent[] = [];
	for (const entry of plan.entries) {
		const spec = ATTACHMENT_KINDS[entry.kind];
		blocks.push(`<attachment location="${entry.path}" kind="${spec.kind}" ${describeAttributes(entry, spec)}>`);
		if (entry.facts.length > 0) {
			blocks.push("<facts>", entry.facts.join("\n"), "</facts>");
		}
		if (entry.listing) {
			blocks.push(`<listing>${describeListing(entry.listing)}</listing>`);
		} else if (entry.text !== "") {
			blocks.push("<content>", cap(entry.text), "</content>");
		}
		if (entry.image) {
			images.push(entry.image);
			blocks.push("<pixels>the image follows this prompt in the order listed above</pixels>");
		}
		blocks.push("</attachment>");
	}

	const prompt =
		"You write recaps for the files and images a user attached earlier in a coding session. The conversation " +
		"is being compacted and your recaps are what the next context sees of those attachments, so a manifest " +
		"has to be enough to decide whether to reopen the file.\n\n" +
		"Write one manifest per attachment, in the given order:\n" +
		'- start it with `<manifest location="THE PATH">`, end it with `</manifest>`, and copy the path exactly;\n' +
		"- fill only what the material supports; omit a field you cannot fill and never invent entries, " +
		"files, values or findings;\n" +
		"- `<facts>` holds values computed from the bytes (signature, checksum, timestamps); fill the " +
		"outline's checksum, dates and detected_format from them rather than guessing;\n" +
		"- keep each manifest under 400 tokens, with at most 6 items per list;\n" +
		"- write bare YAML: no code fences, no commentary outside the manifests.\n\n" +
		ATTACHMENT_KIND_ORDER.map(
			(kind) => `<outline kind="${kind}">\n${ATTACHMENT_KINDS[kind].outline}\n</outline>`,
		).join("\n") +
		"\n\n<attachments>\n" +
		blocks.join("\n") +
		"\n</attachments>";
	return { prompt, images };
}

const MANIFEST_PATTERN = /<manifest location="([^"]*)">([\s\S]*?)<\/manifest>/g;

/** Manifests the model returned, keyed only by paths this plan knows. */
export function parseAttachmentManifests(text: string, paths: ReadonlySet<string>): Map<string, string> {
	const manifests = new Map<string, string>();
	for (const match of text.matchAll(MANIFEST_PATTERN)) {
		const location = match[1];
		const body = match[2].trim();
		if (!paths.has(location) || body === "" || manifests.has(location)) continue;
		manifests.set(location, cap(body));
	}
	return manifests;
}

/**
 * Runs the manifest request and returns what the model wrote. A model that fails
 * or answers with nothing costs manifests, not the compaction: the caller renders
 * the paths and samples instead.
 */
export async function requestAttachmentManifests(
	plan: AttachmentPlan,
	request: (prompt: string, images: readonly ImageContent[]) => Promise<AssistantMessage>,
): Promise<{ manifests: Map<string, string>; usage: Usage | undefined }> {
	const { prompt, images } = buildAttachmentPrompt(plan);
	const response = await request(prompt, images);
	return {
		manifests: parseAttachmentManifests(
			contentText(response.content),
			new Set(plan.entries.map((entry) => entry.path)),
		),
		usage: response.usage,
	};
}

/**
 * The `## Attachments` section: every kept path with the manifest written for it,
 * and a head of the content as the fallback for an entry the model left out.
 */
export function buildAttachmentsSection(plan: AttachmentPlan, manifests: ReadonlyMap<string, string>): string {
	if (plan.entries.length === 0 && plan.pathlessImages === 0) return "";

	const lines = plan.entries.map((entry) => `- \`${entry.path}\` (${ATTACHMENT_KINDS[entry.kind].label})`);
	if (plan.dropped > 0) {
		lines.unshift(
			`- ${plan.dropped} older attachment${plan.dropped === 1 ? "" : "s"} omitted: the recap keeps the ${
				MAX_ATTACHMENTS
			} most recent`,
		);
	}
	if (plan.pathlessImages > 0) {
		lines.push(
			`- ${plan.pathlessImages} image attachment${plan.pathlessImages === 1 ? "" : "s"} without a recorded path ` +
				"(pasted or inlined; the content cannot be reloaded from disk)",
		);
	}

	const bodies = plan.entries.map((entry) => {
		const manifest = manifests.get(entry.path);
		if (manifest !== undefined) return `### attachment \`${entry.path}\`\n\n${manifest}`;
		if (entry.text === "") {
			// Metadata-only kinds still have the material the model saw; keep it rather
			// than dropping the entry.
			if (entry.facts.length === 0) return undefined;
			return `### attached file \`${entry.path}\` (no manifest; metadata)\n\n${entry.facts.join("\n")}`;
		}
		// No manifest: the sample is all that survives of the content, so it must
		// still say how to read the rest.
		return `### attached file \`${entry.path}\` (no manifest; sample)\n\n${cap(entry.text)}`;
	});
	const bodyText = bodies.filter((body) => body !== undefined).join("\n\n");

	return (
		"\n\n## Attachments (post-compact context)\n\n" +
		`Files and images the user attached earlier — the ${MAX_ATTACHMENTS} most recent, oldest dropped. Each entry ` +
		`below is either a manifest written from the attachment at compaction time or, when no manifest was ` +
		`written, a sample of its content; both stop at ${ATTACHMENT_TOKEN_CAP / 1000}k tokens per attachment. ` +
		"Read the path with the read tool for the full content, and skip any path that no longer exists.\n\n" +
		lines.join("\n") +
		(bodyText === "" ? "" : `\n\n${bodyText}`)
	);
}

/** How one attachment kind is recognised, read and recapped. Handlers are asked in list order. */
interface AttachmentKindSpec {
	readonly kind: AttachmentKind;
	/** What the section calls an entry of this kind. */
	readonly label: string;
	/** True when a collected attachment belongs to this kind. The last kind claims everything. */
	claims(attachment: CollectedAttachment, bytes: Buffer | undefined): boolean;
	/**
	 * Fills the material the recap is written from, given the file's bytes. Called
	 * only when the file still exists; a kind with nothing more to read leaves the
	 * transcript copy as it is.
	 */
	gather(entry: AttachmentEntry, bytes: Buffer, acceptsImages: boolean): void;
	/** Attributes the attachment tag carries beyond name and size. */
	attributes?(entry: AttachmentEntry): string[];
	/** The outline the model answers for this kind. */
	readonly outline: string;
}

const OUTLINE_TEXT = [
	'version: "1.0"',
	"file:",
	'  name: "<file name>"',
	'  type: "text"',
	'  format: "<markdown | source | config | data | …>"',
	"  size: <bytes>",
	'  language: "<language>"',
	"document:",
	'  title: "<title>"',
	'  document_type: "<technical_design | guide | notes | …>"',
	"  overview: >",
	"    Two or three lines on what the document covers.",
	"  purpose: >",
	"    Why it exists.",
	"  audience: [<who it is written for>]",
	"content:",
	"  topics: [<what it covers>]",
	"  key_points: [<the claims worth carrying>]",
	"  entities:",
	"    - name: <name>",
	"      type: <software_component | interface | person | …>",
	"  facts:",
	"    - subject: <subject>",
	"      relation: <relation>",
	"      object: <object>",
	"  decisions:",
	"    - description: <decision>",
	"      rationale: <why>",
	"  action_items:",
	"    - description: <task>",
	'      status: "<pending | done | unknown>"',
	"structure:",
	"  sections:",
	"    - title: <section title>",
	"      summary: <one line>",
	"  references: [<paths or links the document cites>]",
	"technical:",
	"  line_count: <lines>",
	"  word_count: <words>",
	"assessment:",
	'  completeness: "<high | medium | low>"',
	'  confidence: "<high | medium | low>"',
	"  limitations: [<what you could not tell>]",
].join("\n");

const OUTLINE_IMAGE = [
	'version: "1.0"',
	"file:",
	'  name: "<file name>"',
	'  type: "image"',
	'  format: "<JPEG | PNG | WebP | …>"',
	"  size: <bytes>",
	"image:",
	"  overview: >",
	"    What the image shows.",
	"  subjects:",
	"    - type: <person | object | text | screenshot | diagram | …>",
	"      description: <one line>",
	"      position: <center | background | …>",
	"  scene:",
	"    setting: <place>",
	"    time: <time of day>",
	"    environment: <environment>",
	"  composition:",
	"    perspective: <perspective>",
	"    orientation: <landscape | portrait | square>",
	"    layout: <how it is arranged>",
	"  visual_attributes:",
	"    style: <photograph | illustration | screenshot | …>",
	"    dominant_colors: [<colors>]",
	"    lighting: <lighting>",
	"    mood: <mood>",
	"  text_content:",
	"    detected: <true | false>",
	"    content: [<quoted text in the image>]",
	"  technical:",
	"    width: <pixels>",
	"    height: <pixels>",
	'    aspect_ratio: "<16:9>"',
	"  semantic_tags: [<tags>]",
	"  assessment:",
	'    image_quality: "<high | medium | low>"',
	'    confidence: "<high | medium | low>"',
	"    limitations: [<no pixels provided, metadata only, …>]",
].join("\n");

const OUTLINE_ARCHIVE = [
	'version: "1.0"',
	"file:",
	'  name: "<file name>"',
	'  type: "archive"',
	'  format: "<zip | tar | tar.gz | …>"',
	"  size: <bytes>",
	"archive:",
	"  overview: >",
	"    What the archive holds.",
	"  format_details:",
	"    compression_method: <method>",
	"    encrypted: <true | false>",
	"  statistics:",
	"    total_entries: <entries>",
	"    total_files: <files>",
	"    total_directories: <directories>",
	"    compressed_size: <bytes>",
	"    uncompressed_size: <bytes>",
	"  structure:",
	"    - path: <directory>",
	"      file_count: <files>",
	"      summary: <one line>",
	"  contents:",
	"    file_types:",
	"      - extension: <extension>",
	"        count: <files>",
	"    important_files:",
	"      - path: <path in the archive>",
	"        description: <one line>",
	"  key_findings: [<what matters for the task>]",
	"  security:",
	"    contains_executable_files: <true | false>",
	"    contains_encrypted_entries: <true | false>",
	"    suspicious_entries: [<path>]",
].join("\n");

const OUTLINE_BINARY = [
	'version: "1.0"',
	"file:",
	'  name: "unknown.dat"',
	'  path: "/data/unknown.dat"',
	'  type: "unknown"',
	'  extension: ".dat"',
	'  mime_type: "application/octet-stream"',
	"  size: 102400",
	"  created_at: null",
	"  modified_at: null",
	"  checksum:",
	'    algorithm: "sha256"',
	"    value: null",
	"analysis:",
	'  status: "unsupported"',
	"  method: null",
	"  overview: >",
	"    File content could not be identified or analyzed.",
	"  detected_format: null",
	"  detected_encoding: null",
	"  observations: []",
	"  limitations:",
	'    - "Unsupported or unrecognized file format."',
	"  errors: []",
	"metadata:",
	"  available: false",
	"  properties: {}",
	"assessment:",
	"  content_identified: false",
	"  content_accessible: false",
	'  confidence: "none"',
	"  recommendations:",
	'    - "Inspect file format or signature."',
	'    - "Use an appropriate parser if available."',
].join("\n");

/** Extensions whose content the model cannot read here, so a listing is what it gets. */
const ARCHIVE_SUFFIXES = [
	".tar.bz2",
	".tar.gz",
	".tar.xz",
	".tbz2",
	".tgz",
	".txz",
	".bz2",
	".gz",
	".rar",
	".tar",
	".xz",
	".zip",
	".7z",
];

/** Image formats both a vision model and the transcript can carry. */
const IMAGE_MEDIA_TYPES: Record<string, { mediaType: string; format: string }> = {
	".avif": { mediaType: "image/avif", format: "AVIF" },
	".bmp": { mediaType: "image/bmp", format: "BMP" },
	".gif": { mediaType: "image/gif", format: "GIF" },
	".heic": { mediaType: "image/heic", format: "HEIC" },
	".heif": { mediaType: "image/heif", format: "HEIF" },
	".jpeg": { mediaType: "image/jpeg", format: "JPEG" },
	".jpg": { mediaType: "image/jpeg", format: "JPEG" },
	".png": { mediaType: "image/png", format: "PNG" },
	".tif": { mediaType: "image/tiff", format: "TIFF" },
	".tiff": { mediaType: "image/tiff", format: "TIFF" },
	".webp": { mediaType: "image/webp", format: "WebP" },
};

/** Leading bytes that name a format on their own; `offset` covers the ones that do not start the file. */
const SIGNATURES: ReadonlyArray<{ offset: number; magic: Buffer; mediaType: string }> = [
	{ offset: 0, magic: Buffer.from([0x1f, 0x8b]), mediaType: "application/gzip" },
	{ offset: 0, magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), mediaType: "application/zip" },
	{ offset: 0, magic: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: "image/png" },
	{ offset: 0, magic: Buffer.from([0xff, 0xd8, 0xff]), mediaType: "image/jpeg" },
	{ offset: 0, magic: Buffer.from("GIF8"), mediaType: "image/gif" },
	{ offset: 0, magic: Buffer.from("%PDF"), mediaType: "application/pdf" },
	{ offset: 0, magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), mediaType: "application/x-elf" },
	{ offset: 0, magic: Buffer.from([0xfe, 0xed, 0xfa, 0xce]), mediaType: "application/x-mach-binary" },
	{ offset: 0, magic: Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), mediaType: "application/x-mach-binary" },
	{ offset: 0, magic: Buffer.from("MZ"), mediaType: "application/vnd.microsoft.portable-executable" },
	{ offset: 0, magic: Buffer.from("SQLite format 3\0"), mediaType: "application/vnd.sqlite3" },
	{ offset: 0, magic: Buffer.from([0x00, 0x61, 0x73, 0x6d]), mediaType: "application/wasm" },
	{ offset: 0, magic: Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), mediaType: "application/x-xz" },
	{ offset: 0, magic: Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), mediaType: "application/x-7z-compressed" },
	{ offset: 0, magic: Buffer.from("Rar!"), mediaType: "application/vnd.rar" },
	{ offset: 0, magic: Buffer.from("BZh"), mediaType: "application/x-bzip2" },
	{ offset: 0, magic: Buffer.from("OggS"), mediaType: "application/ogg" },
	{ offset: 0, magic: Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00]), mediaType: "font/ttf" },
	{ offset: 0, magic: Buffer.from("wOFF"), mediaType: "font/woff" },
	{ offset: 257, magic: Buffer.from("ustar"), mediaType: "application/x-tar" },
];

interface CollectedAttachment {
	path: string;
	/** Body of the `<file name>` block the model saw; `""` for images and empty blocks. */
	content: string;
	/** Path appeared as an image token or an image `<file>` block. */
	image: boolean;
}

/** Recognition order, most specific first; `binary` is last and claims whatever the others do not. */
export const ATTACHMENT_KIND_ORDER: readonly AttachmentKind[] = ["image", "archive", "text", "binary"];

/** How each attachment kind is recognised, read and recapped. */
export const ATTACHMENT_KINDS: Record<AttachmentKind, AttachmentKindSpec> = {
	image: {
		kind: "image",
		label: "image",
		claims: (attachment) => attachment.image,
		gather: (entry, bytes, acceptsImages) => {
			if (!acceptsImages || bytes.length > IMAGE_BYTES_CAP) return;
			const media = imageMedia(entry.path);
			if (media !== undefined) {
				entry.image = { type: "image", data: bytes.toString("base64"), mimeType: media.mediaType };
			}
		},
		attributes: (entry) => {
			const format = imageMedia(entry.path)?.format;
			return [
				...(format === undefined ? [] : [`format="${format}"`]),
				...(entry.image === undefined ? ['pixels="unavailable"'] : []),
			];
		},
		outline: OUTLINE_IMAGE,
	},
	archive: {
		kind: "archive",
		label: "archive",
		claims: (attachment) => ARCHIVE_SUFFIXES.some((suffix) => attachment.path.toLowerCase().endsWith(suffix)),
		gather: (entry, bytes) => {
			if (entry.path.toLowerCase().endsWith(".zip") && bytes.length <= ARCHIVE_BYTES_CAP) {
				entry.listing = readZipListing(bytes);
			}
		},
		attributes: (entry) => [entry.listing === undefined ? 'listing="unavailable"' : 'listing="central-directory"'],
		outline: OUTLINE_ARCHIVE,
	},
	text: {
		kind: "text",
		label: "text document",
		// A `<file>` body is text by construction: it is the content the model read.
		// The file on disk outranks the transcript copy: a `.dat` attached with a
		// text body is still binary when its bytes say so.
		claims: (attachment, bytes) => looksLikeText(bytes?.subarray(0, 512).toString("utf8") ?? attachment.content),
		gather: (entry, bytes) => {
			// The file wins over the transcript copy: it is the current content, and it
			// is the copy the agent would read if it reopened the path.
			entry.text = bytes.toString("utf8");
		},
		outline: OUTLINE_TEXT,
	},
	binary: {
		kind: "binary",
		label: "binary file",
		claims: () => true,
		// The outline asks for format, checksum and timestamps, so the model gets
		// them: nothing here is guessed from the content, the model reads the
		// signature and the conversation.
		gather: (entry, bytes) => {
			// Bytes that reached the transcript as text are not a sample worth handing on.
			entry.text = "";
			entry.facts.push(...describeBytes(entry.path, bytes));
		},
		outline: OUTLINE_BINARY,
	},
};

function classifyAttachment(attachment: CollectedAttachment, bytes: Buffer | undefined): AttachmentKind {
	return ATTACHMENT_KIND_ORDER.find((kind) => ATTACHMENT_KINDS[kind].claims(attachment, bytes)) ?? "binary";
}

/** Attached files and images in order of first appearance, deduped by path. */
function collectAttachments(messages: readonly AgentMessage[]): {
	attachments: CollectedAttachment[];
	pathlessImages: number;
} {
	const attachments: CollectedAttachment[] = [];
	const indexByPath = new Map<string, number>();
	const record = (path: string, image: boolean, content: string) => {
		const index = indexByPath.get(path);
		if (index === undefined) {
			indexByPath.set(path, attachments.length);
			attachments.push({ path, image, content });
			return;
		}
		// Re-attached later: the newest block is the version the model saw last.
		if (content !== "") attachments[index] = { path, image: image || attachments[index].image, content };
	};

	let pathlessImages = 0;
	for (const message of messages) {
		if (message.role !== "user") continue;
		const text = contentText(message.content);
		let images = 0;
		for (const block of message.content) {
			if (typeof block !== "string" && block.type === "image") images++;
		}
		const imagePaths: string[] = [];
		for (const token of text.split(/\s+/)) {
			const candidate = token.replace(/^["'`([{<]+/, "").replace(/["'`)\]}>,.;]+$/, "");
			if (!IMAGE_PATH_TOKEN.test(candidate)) continue;
			imagePaths.push(candidate);
			record(candidate, true, "");
		}
		pathlessImages += Math.max(0, images - imagePaths.length);

		FILE_ATTACHMENT_PATTERN.lastIndex = 0;
		for (let match = FILE_ATTACHMENT_PATTERN.exec(text); match !== null; match = FILE_ATTACHMENT_PATTERN.exec(text)) {
			// An image arrives as a `<file name>` block too, but its body is a hint
			// line, not content — the bytes were never in the transcript.
			if (IMAGE_PATH_TOKEN.test(match[1])) {
				record(match[1], true, "");
				continue;
			}
			record(match[1], false, match[2].trim());
		}
	}
	return { attachments, pathlessImages };
}

/** Builds one entry from a collected attachment, letting its kind read the file. */
function gatherAttachment(attachment: CollectedAttachment, acceptsImages: boolean): AttachmentEntry {
	const bytes = readAttachmentFile(attachment.path);
	const spec = ATTACHMENT_KINDS[classifyAttachment(attachment, bytes)];
	const entry: AttachmentEntry = {
		path: attachment.path,
		kind: spec.kind,
		size: undefined,
		text: attachment.content,
		listing: undefined,
		image: undefined,
		facts: [],
	};
	if (bytes === undefined) return entry;
	entry.size = bytes.length;
	spec.gather(entry, bytes, acceptsImages);
	return entry;
}

function readAttachmentFile(path: string): Buffer | undefined {
	try {
		if (!statSync(path).isFile()) return undefined;
		return readFileSync(path);
	} catch {
		// Deleted or unreadable since it was attached: the recap falls back to what
		// the transcript kept.
		return undefined;
	}
}

function imageMedia(path: string): { mediaType: string; format: string } | undefined {
	return IMAGE_MEDIA_TYPES[extname(path).toLowerCase()];
}

function describeAttributes(entry: AttachmentEntry, spec: AttachmentKindSpec): string {
	const name = entry.path.split("/").at(-1) ?? entry.path;
	const parts = [`name="${name}"`];
	if (entry.size !== undefined) parts.push(`size="${entry.size}"`);
	return [...parts, ...(spec.attributes?.(entry) ?? [])].join(" ");
}

/** The listing as text: one line per entry, capped at LISTING_LINES_CAP lines. */
function describeListing(listing: ZipListing): string {
	const totals = [
		`entries="${listing.totalEntries}"`,
		`files="${listing.totalFiles}"`,
		`directories="${listing.totalDirectories}"`,
		`compressed="${listing.compressedSize}"`,
		`uncompressed="${listing.uncompressedSize}"`,
		`encrypted="${listing.encrypted}"`,
	].join(" ");
	const lines = listing.entries
		.slice(0, LISTING_LINES_CAP)
		.map((entry) => (entry.directory ? `${entry.path}` : `${entry.path} ${entry.size}`));
	if (listing.entries.length > LISTING_LINES_CAP) {
		lines.push(`… ${listing.totalEntries - LISTING_LINES_CAP} further entries not listed`);
	}
	return `\n<totals ${totals}/>\n${lines.join("\n")}\n`;
}

/**
 * Whether a `<file>` body is text at all. A binary attached that way arrives with
 * control bytes and NULs; recapping it as a text document would describe mojibake.
 */
function looksLikeText(content: string): boolean {
	if (content === "") return false;
	let control = 0;
	for (let index = 0; index < content.length; index++) {
		const code = content.charCodeAt(index);
		if (code === 0) return false;
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) control++;
	}
	return control * 20 <= content.length;
}

/** Signature, checksum and timestamps of a file whose format the model must judge itself. */
function describeBytes(path: string, bytes: Buffer): string[] {
	const times = readTimes(path);
	return [
		`extension: "${extname(path).toLowerCase()}"`,
		`mime_type: "${sniffMediaType(bytes)}"`,
		`created: ${times.created}`,
		`modified: ${times.modified}`,
		`sha256: "${createHash("sha256").update(bytes).digest("hex")}"`,
		`signature_hex: "${bytes.subarray(0, SIGNATURE_BYTES).toString("hex")}"`,
		`signature_ascii: ${JSON.stringify(printable(bytes.subarray(0, SIGNATURE_BYTES)))}`,
	];
}

/** Modification and creation time, when the file system reports them. */
function readTimes(path: string): { created: string; modified: string } {
	try {
		const stats = statSync(path);
		const created = stats.birthtimeMs > 0 ? new Date(stats.birthtimeMs).toISOString() : "(unavailable)";
		return { created, modified: new Date(stats.mtimeMs).toISOString() };
	} catch {
		// Gone between the read and this call: the recap keeps the bytes it has.
		return { created: "(unavailable)", modified: "(unavailable)" };
	}
}

/** Media type from the leading bytes, as `application/octet-stream` when no signature matches. */
function sniffMediaType(bytes: Buffer): string {
	for (const signature of SIGNATURES) {
		if (bytes.subarray(signature.offset, signature.offset + signature.magic.length).equals(signature.magic)) {
			return signature.mediaType;
		}
	}
	return "application/octet-stream";
}

/** The same bytes as text, unprintable ones as `.` so a signature reads at a glance. */
function printable(bytes: Buffer): string {
	let text = "";
	for (const byte of bytes) text += byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : ".";
	return text;
}

/** Cut at the per-attachment cap; the section header says the cap, so nothing is marked inline. */
function cap(text: string): string {
	return text.length > ATTACHMENT_CHAR_CAP ? text.slice(0, ATTACHMENT_CHAR_CAP) : text;
}
