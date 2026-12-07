/**
 * Tests for PlanReviewPromptComponent: the inline review prompt offers the
 * canonical PLAN_REVIEW_CHOICES (approve-with-mode / stay) and picks them via
 * arrows, j/k, digits, and enter; escape stays in plan mode.
 */

import assert from "node:assert/strict";
import { beforeAll, describe, it } from "vitest";
import { initTheme, theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
import {
	PLAN_REVIEW_CHOICES,
	type PlanReviewDialogChoice,
	PlanReviewPromptComponent,
} from "../../src/extensions/plan/review-prompt.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function makeComponent(
	onDone: (choice: PlanReviewDialogChoice | undefined) => void = () => {},
): PlanReviewPromptComponent {
	return new PlanReviewPromptComponent({ theme, onDone });
}

function renderText(component: PlanReviewPromptComponent, width = 100): string {
	return component.render(width).map(stripAnsi).join("\n");
}

beforeAll(() => {
	initTheme("dark");
});

describe("PlanReviewPromptComponent rendering", () => {
	it("shows the canonical choices with their positions and the key hints", () => {
		const text = renderText(makeComponent());

		for (const choice of PLAN_REVIEW_CHOICES) assert.ok(text.includes(choice.label), `missing ${choice.label}`);
		assert.ok(text.includes("1."));
		assert.ok(text.includes("4."));
		assert.ok(text.includes("1-4 choose"));
		assert.ok(!text.includes("Edit plan"));
	});

	it("marks the selected choice with the arrow", () => {
		const component = makeComponent();
		assert.ok(renderText(component).includes("→ 1. Approve & auto-accept edits"));

		component.handleInput("\x1b[B");
		const lines = component.render(100).map(stripAnsi);
		assert.ok(!lines.some((line) => line.includes("→ 1. ")));
		assert.ok(lines.some((line) => line.includes("→ 2. Approve & run in auto mode")));
	});

	it("keeps the hint inside the width it is given", () => {
		for (const line of makeComponent().render(30).map(stripAnsi)) assert.ok(line.length <= 30, line);
	});
});

describe("PlanReviewPromptComponent input", () => {
	it("enter confirms the default (Approve & auto-accept edits) choice", () => {
		const seen: Array<PlanReviewDialogChoice | undefined> = [];
		makeComponent((choice) => seen.push(choice)).handleInput("\r");
		assert.deepEqual(seen, ["approveAcceptEdits"]);
	});

	it("arrow keys move the selection and enter confirms it", () => {
		const seen: Array<PlanReviewDialogChoice | undefined> = [];
		const component = makeComponent((choice) => seen.push(choice));
		component.handleInput("\x1b[B"); // down → Approve & run in auto mode
		component.handleInput("\x1b[B"); // down → Approve & bypass permissions
		component.handleInput("\x1b[B"); // down → Stay in plan mode
		component.handleInput("\r");
		assert.deepEqual(seen, ["stay"]);
	});

	it("j and k move the selection", () => {
		const seen: Array<PlanReviewDialogChoice | undefined> = [];
		const component = makeComponent((choice) => seen.push(choice));
		component.handleInput("j");
		component.handleInput("j");
		component.handleInput("k");
		component.handleInput("\r");
		assert.deepEqual(seen, ["approveAuto"]);
	});

	it("does not move past the ends", () => {
		const top: Array<PlanReviewDialogChoice | undefined> = [];
		const ascending = makeComponent((choice) => top.push(choice));
		ascending.handleInput("k");
		ascending.handleInput("\r");
		assert.deepEqual(top, ["approveAcceptEdits"]);

		const bottom: Array<PlanReviewDialogChoice | undefined> = [];
		const descending = makeComponent((choice) => bottom.push(choice));
		for (let i = 0; i < 8; i++) descending.handleInput("\x1b[B");
		descending.handleInput("\r");
		assert.deepEqual(bottom, ["stay"]);
	});

	it("digit keys pick a choice directly", () => {
		const auto: Array<PlanReviewDialogChoice | undefined> = [];
		makeComponent((choice) => auto.push(choice)).handleInput("2");
		assert.deepEqual(auto, ["approveAuto"]);

		const stay: Array<PlanReviewDialogChoice | undefined> = [];
		makeComponent((choice) => stay.push(choice)).handleInput("4");
		assert.deepEqual(stay, ["stay"]);
	});

	it("escape stays in plan mode", () => {
		const seen: Array<PlanReviewDialogChoice | undefined> = [];
		makeComponent((choice) => seen.push(choice)).handleInput("\x1b");
		assert.deepEqual(seen, ["stay"]);
	});
});
