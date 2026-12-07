/**
 * Inline plan block for the TUI transcript: the plan's rendered markdown
 * under a title rule, appended with pi.appendEntry so it stays in the
 * transcript instead of covering it in a dialog. The renderer is registered
 * in plan/index.ts; the block wraps to the transcript width and scrolls with
 * the transcript, so clipping and paging live with the chat view, not here.
 */

import { type Component, Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import { getMarkdownTheme, type Theme } from "../../../../coding-agent/src/modes/interactive/theme/theme.ts";

/** Entry type whose renderer draws the plan block (registered in plan/index.ts). */
export const PLAN_ENTRY_TYPE = "plan";

export interface PlanEntryData {
	/** Header rule text: "Plan ready for review" or "Plan". */
	title: string;
	plan: string;
}

export class PlanEntryComponent implements Component {
	private theme: Theme;
	private title: string;
	private markdown: Markdown;

	constructor(theme: Theme, data: PlanEntryData) {
		this.theme = theme;
		this.title = data.title;
		this.markdown = new Markdown(data.plan.trim(), 1, 0, getMarkdownTheme());
	}

	render(width: number): string[] {
		const titlePlain = ` ${this.title} `;
		const header =
			this.theme.fg("accent", titlePlain) +
			this.theme.fg("borderMuted", "─".repeat(Math.max(0, width - titlePlain.length)));
		const lines = [truncateToWidth(header, width), ""];
		for (const line of this.markdown.render(width)) lines.push(truncateToWidth(line, width));
		return lines;
	}

	invalidate(): void {
		this.markdown.invalidate();
	}
}
