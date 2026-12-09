/**
 * TUI component for a resolved `text_comment` block: lays the passage out on a
 * character grid (layout.ts) and paints the segments with the theme.
 */

import type { Theme } from "../../../../coding-agent/src/modes/interactive/theme/theme.ts";
import { type Line, layoutBlock, type Segment } from "./layout.ts";
import type { CommentKind, TextCommentDetails } from "./types.ts";

const KIND_COLOR: Record<CommentKind, "accent" | "mdLink" | "warning"> = {
	term: "accent",
	note: "mdLink",
	risk: "warning",
};

export class TextCommentBlock {
	private details: TextCommentDetails;
	private expanded: boolean;
	private theme: Theme;
	private cached?: { width: number; lines: string[] };

	constructor(details: TextCommentDetails, expanded: boolean, theme: Theme) {
		this.details = details;
		this.expanded = expanded;
		this.theme = theme;
	}

	render(width: number): string[] {
		if (this.cached && this.cached.width === width) return this.cached.lines;
		const lines = layoutBlock(this.details, { cols: width, expanded: this.expanded }).map((line) => this.paint(line));
		this.cached = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cached = undefined;
	}

	private paint(line: Line): string {
		let out = "";
		for (const segment of line) out += this.style(segment);
		return out;
	}

	private style(segment: Segment): string {
		const t = this.theme;
		switch (segment.cls) {
			case "text":
				return segment.text;
			case "border":
				return t.fg("borderMuted", segment.text);
			case "dim":
				return t.fg("dim", segment.text);
			case "title":
				return t.fg("toolTitle", t.bold(segment.text));
			case "strong":
				return t.bold(segment.text);
			case "kind": {
				const color = KIND_COLOR[segment.kind];
				return t.fg(color, segment.bold ? t.bold(segment.text) : segment.text);
			}
		}
	}
}
