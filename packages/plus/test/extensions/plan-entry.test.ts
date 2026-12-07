/**
 * Tests for PlanEntryComponent: the inline transcript block renders the plan
 * as markdown under a title rule, keeps every plan line (the transcript
 * scrolls, so no clipping), and stays within the width it is given.
 */

import assert from "node:assert/strict";
import { beforeAll, describe, it } from "vitest";
import { initTheme, theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
import { PlanEntryComponent } from "../../src/extensions/plan/entry.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function renderPlain(component: PlanEntryComponent, width = 100): string[] {
	return component.render(width).map(stripAnsi);
}

beforeAll(() => {
	initTheme("dark");
});

describe("PlanEntryComponent rendering", () => {
	it("renders the title rule and the plan markdown without raw syntax", () => {
		const component = new PlanEntryComponent(theme, {
			title: "Plan ready for review",
			plan: "## Step one\n\nDo the **first** thing.",
		});
		const text = renderPlain(component).join("\n");

		assert.ok(text.includes("Plan ready for review"));
		assert.ok(!text.includes("## Step one"), "heading markers must not appear raw");
		assert.ok(text.includes("Step one"));
		assert.ok(!text.includes("**first**"), "bold markers must not appear raw");
		assert.ok(text.includes("first"));
	});

	it("carries no review choices or hints — the prompt renders them", () => {
		const text = renderPlain(new PlanEntryComponent(theme, { title: "Plan", plan: "Some plan" })).join("\n");

		assert.ok(!text.includes("Approve & auto-accept edits"));
		assert.ok(!text.includes("esc stay in plan mode"));
	});
});

describe("PlanEntryComponent sizing", () => {
	it("keeps every plan line instead of clipping to a height", () => {
		const plan = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
		const text = renderPlain(new PlanEntryComponent(theme, { title: "Plan", plan })).join("\n");

		assert.ok(text.includes("line 1"));
		assert.ok(text.includes("line 200"), "the whole plan is in the transcript");
	});

	it("wraps to the width it is rendered at", () => {
		const plan = "A sentence long enough that it cannot fit on one narrow line of the transcript.";
		const component = new PlanEntryComponent(theme, { title: "Plan", plan });

		for (const width of [40, 80]) {
			for (const line of renderPlain(component, width)) {
				assert.ok(line.length <= width, `line wider than ${width}: ${line.length}`);
			}
		}
	});

	it("keeps the header on one line at a narrow width", () => {
		const lines = renderPlain(new PlanEntryComponent(theme, { title: "Plan ready for review", plan: "x" }), 10);

		assert.ok(lines[0].length <= 10);
	});
});
