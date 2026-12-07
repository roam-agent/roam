/**
 * Inline review prompt for plan mode: the canonical review choices in the
 * editor slot (a custom UI without overlay), shown under the plan block that
 * plan/index.ts appended to the transcript. The choice set is canonical here
 * and shared by every picker (this prompt, the select fallback, host dialogs).
 */

import { type Component, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../../../../coding-agent/src/modes/interactive/theme/theme.ts";

export type PlanReviewDialogChoice = "approveAcceptEdits" | "approveAuto" | "approveBypass" | "stay";

export const PLAN_REVIEW_CHOICES: ReadonlyArray<{ id: PlanReviewDialogChoice; label: string }> = [
	{ id: "approveAcceptEdits", label: "Approve & auto-accept edits" },
	{ id: "approveAuto", label: "Approve & run in auto mode" },
	{ id: "approveBypass", label: "Approve & bypass permissions" },
	{ id: "stay", label: "Stay in plan mode" },
];

export interface PlanReviewPromptOptions {
	theme: Theme;
	onDone: (choice: PlanReviewDialogChoice) => void;
}

export class PlanReviewPromptComponent implements Component {
	private theme: Theme;
	private onDone: (choice: PlanReviewDialogChoice) => void;
	private selectedIndex = 0;

	constructor(options: PlanReviewPromptOptions) {
		this.theme = options.theme;
		this.onDone = options.onDone;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.onDone("stay");
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selectedIndex = Math.min(PLAN_REVIEW_CHOICES.length - 1, this.selectedIndex + 1);
			return;
		}
		if (matchesKey(data, "enter")) {
			const choice = PLAN_REVIEW_CHOICES[this.selectedIndex];
			if (choice) this.onDone(choice.id);
			return;
		}
		for (let index = 0; index < PLAN_REVIEW_CHOICES.length; index++) {
			if (data === String(index + 1)) {
				this.onDone(PLAN_REVIEW_CHOICES[index].id);
				return;
			}
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const lines: string[] = [""];
		for (let index = 0; index < PLAN_REVIEW_CHOICES.length; index++) {
			const choice = PLAN_REVIEW_CHOICES[index];
			const selected = index === this.selectedIndex;
			const marker = selected ? th.fg("accent", "→") : " ";
			const label = selected ? th.fg("accent", choice.label) : th.fg("text", choice.label);
			lines.push(truncateToWidth(` ${marker} ${th.fg("dim", `${index + 1}.`)} ${label}`, width));
		}
		lines.push("");
		lines.push(
			truncateToWidth(th.fg("dim", "↑↓ navigate · enter select · 1-4 choose · esc stay in plan mode"), width),
		);
		return lines;
	}

	invalidate(): void {}
}
