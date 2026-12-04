/**
 * Tests for plus/src/extensions/ask-user/validate.ts — guardrails that
 * TypeBox cannot express cross-field, plus the model-facing answer format.
 */

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AskUserQuestion } from "../../src/extensions/ask-user/schema.ts";
import { formatAnswers, normalizeYesNoOptions, validateQuestions } from "../../src/extensions/ask-user/validate.ts";

function makeQuestion(overrides: Partial<AskUserQuestion> = {}): AskUserQuestion {
	return {
		question: "Which library should we use?",
		header: "Library",
		options: [
			{ label: "date-fns", description: "Lightweight date utilities" },
			{ label: "dayjs", description: "Moment.js-compatible API" },
		],
		...overrides,
	};
}

describe("validateQuestions", () => {
	it("accepts a well-formed question set", () => {
		assert.equal(validateQuestions([makeQuestion()]), undefined);
		assert.equal(
			validateQuestions([
				makeQuestion(),
				makeQuestion({
					question: "Enable strict mode?",
					header: "Strict",
					options: [
						{ label: "Yes", description: "Strict" },
						{ label: "No", description: "Loose" },
					],
				}),
			]),
			undefined,
		);
	});

	it("rejects wrong question counts", () => {
		assert.match(validateQuestions([]) ?? "", /between 1 and 4/);
		const five = Array.from({ length: 5 }, (_, i) => makeQuestion({ question: `Q${i}?`, header: `H${i}` }));
		assert.match(validateQuestions(five) ?? "", /between 1 and 4/);
	});

	it("rejects duplicate question texts", () => {
		const dup = validateQuestions([makeQuestion(), makeQuestion({ header: "Other header" })]);
		assert.match(dup ?? "", /duplicate question text/);
	});

	it("rejects headers over 12 characters", () => {
		assert.match(validateQuestions([makeQuestion({ header: "X".repeat(13) })]) ?? "", /exceeds 12/);
		assert.equal(validateQuestions([makeQuestion({ header: "X".repeat(12) })]), undefined);
	});

	it("rejects wrong option counts", () => {
		assert.match(
			validateQuestions([makeQuestion({ options: [{ label: "only", description: "one" }] })]) ?? "",
			/between 2 and 4/,
		);
		assert.match(
			validateQuestions([
				makeQuestion({
					options: ["a", "b", "c", "d", "e"].map((label) => ({ label, description: label })),
				}),
			]) ?? "",
			/between 2 and 4/,
		);
	});

	it("rejects duplicate option labels within a question", () => {
		const question = makeQuestion({
			options: [
				{ label: "same", description: "one" },
				{ label: "same", description: "two" },
			],
		});
		assert.match(validateQuestions([question]) ?? "", /duplicate option label/);
	});

	it("rejects a model-supplied Other option", () => {
		const question = makeQuestion({
			options: [
				{ label: "Other", description: "custom" },
				{ label: "No", description: "decline" },
			],
		});
		assert.match(validateQuestions([question]) ?? "", /adds it automatically/);
	});
});

describe("normalizeYesNoOptions", () => {
	function makeYesNo(overrides: Partial<AskUserQuestion> = {}): AskUserQuestion {
		return makeQuestion({
			question: "Enable caching?",
			header: "Caching",
			options: [
				{ label: "Yes, enable the cache layer", description: "" },
				{ label: "No, keep it off", description: "" },
			],
			...overrides,
		});
	}

	it("rewrites verbose yes/no labels to Yes/No and keeps the option order", () => {
		const [q] = normalizeYesNoOptions([makeYesNo()]);
		assert.deepEqual(
			q.options.map((o) => o.label),
			["Yes", "No"],
		);
	});

	it("keeps the model's order when No comes first", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "No", description: "Stay put" },
					{ label: "Yes", description: "Go ahead" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => o.label),
			["No", "Yes"],
		);
	});

	it("preserves a (Recommended) marker", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "Yes, migrate now (recommended)", description: "" },
					{ label: "No", description: "" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => o.label),
			["Yes (Recommended)", "No"],
		);
	});

	it("moves the stripped nuance into an empty description", () => {
		const [q] = normalizeYesNoOptions([makeYesNo()]);
		assert.deepEqual(
			q.options.map((o) => o.description),
			["enable the cache layer", "keep it off"],
		);
	});

	it("keeps an existing description over the stripped nuance", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "Yes, enable it", description: "Adds a Redis layer" },
					{ label: "No", description: "Nothing changes" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => o.description),
			["Adds a Redis layer", "Nothing changes"],
		);
	});

	it("leaves non-yes/no questions untouched (same array)", () => {
		const questions = [makeQuestion()];
		assert.equal(normalizeYesNoOptions(questions), questions);
	});

	it("ignores three-option and multiSelect questions", () => {
		const three = makeQuestion({
			options: [
				{ label: "Yes", description: "a" },
				{ label: "No", description: "b" },
				{ label: "Maybe", description: "c" },
			],
		});
		const multi = makeYesNo({ multiSelect: true });
		const questions = [three, multi];
		assert.equal(normalizeYesNoOptions(questions), questions);
	});

	it("rewrites dialog-style OK/Cancel pairs to Yes/No", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "OK", description: "Apply the patch now" },
					{ label: "Cancel", description: "Leave the tree untouched" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => o.label),
			["Yes", "No"],
		);
	});

	it("rewrites Confirm/Decline and moves the stripped nuance into an empty description", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "Confirm — delete the branch", description: "" },
					{ label: "Decline", description: "" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => [o.label, o.description]),
			[
				["Yes", "delete the branch"],
				["No", ""],
			],
		);
	});

	it("keeps a (Recommended) marker on a synonym label", () => {
		const [q] = normalizeYesNoOptions([
			makeYesNo({
				options: [
					{ label: "Yes (Recommended)", description: "migrate" },
					{ label: "Cancel", description: "stay put" },
				],
			}),
		]);
		assert.deepEqual(
			q.options.map((o) => o.label),
			["Yes (Recommended)", "No"],
		);
	});

	it("leaves a synonym paired with a content option untouched", () => {
		const questions = [
			makeYesNo({
				options: [
					{ label: "Okay", description: "a" },
					{ label: "None of the above", description: "b" },
				],
			}),
		];
		assert.equal(normalizeYesNoOptions(questions), questions);
	});

	it("leaves questions alone that merely start with a yes/no prefix word", () => {
		const questions = [
			makeYesNo({
				options: [
					{ label: "Yesterday", description: "a" },
					{ label: "North", description: "b" },
				],
			}),
		];
		assert.equal(normalizeYesNoOptions(questions), questions);
	});
});

describe("formatAnswers", () => {
	it("serializes each answer keyed by question text", () => {
		const questions = [makeQuestion(), makeQuestion({ question: "Enable strict mode?", header: "Strict" })];
		const text = formatAnswers(questions, {
			"Which library should we use?": "date-fns",
			"Enable strict mode?": "Yes, and lint",
		});
		assert.ok(text.includes('"Which library should we use?"="date-fns"'));
		assert.ok(text.includes('"Enable strict mode?"="Yes, and lint"'));
		assert.ok(text.includes("You can now continue with the user's answers in mind."));
	});

	it("marks unanswered questions explicitly", () => {
		const text = formatAnswers([makeQuestion()], {});
		assert.ok(text.includes('="(no answer)"'));
	});
});
