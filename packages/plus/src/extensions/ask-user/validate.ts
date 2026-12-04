/**
 * Guardrail validation, boundary normalization and answer formatting for the
 * ask_user tool. Pure functions — no TUI or provider dependencies.
 */

import type { AskUserAnswers, AskUserOption, AskUserQuestion } from "./schema.ts";
import { CHIP_MAX, MAX_OPTIONS, MAX_QUESTIONS, MIN_OPTIONS, OTHER_LABEL } from "./schema.ts";

/**
 * Validate guardrails that TypeBox cannot express cross-field. Returns the
 * first violation as a human-readable string, or undefined when valid.
 */
export function validateQuestions(questions: AskUserQuestion[]): string | undefined {
	if (questions.length < 1 || questions.length > MAX_QUESTIONS) {
		return `questions must contain between 1 and ${MAX_QUESTIONS} questions`;
	}
	const seenTexts = new Set<string>();
	for (const q of questions) {
		if (seenTexts.has(q.question)) return `duplicate question text: "${q.question}"`;
		seenTexts.add(q.question);
		if (q.header.length > CHIP_MAX) {
			return `header "${q.header}" exceeds ${CHIP_MAX} characters`;
		}
		if (q.options.length < MIN_OPTIONS || q.options.length > MAX_OPTIONS) {
			return `question "${q.question}" must have between ${MIN_OPTIONS} and ${MAX_OPTIONS} options`;
		}
		const seenLabels = new Set<string>();
		for (const option of q.options) {
			if (seenLabels.has(option.label)) {
				return `duplicate option label "${option.label}" in question "${q.question}"`;
			}
			seenLabels.add(option.label);
			if (option.label.toLowerCase() === OTHER_LABEL.toLowerCase()) {
				return `do not provide an "${OTHER_LABEL}" option — the UI adds it automatically`;
			}
		}
	}
	return undefined;
}

const AFFIRMATIVE_RE = /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|confirm(?:ed)?|proceed|go ahead)\b/i;
const NEGATIVE_RE = /^\s*(?:no(?:pe)?|nah|cancel(?:led|ed)?|abort|decline)\b/i;
const RECOMMENDED_RE = /\(\s*recommended\s*\)/i;

/** Which side of a yes/no question a label answers; undefined for content choices. */
function yesNoWord(label: string): "yes" | "no" | undefined {
	if (AFFIRMATIVE_RE.test(label)) return "yes";
	if (NEGATIVE_RE.test(label)) return "no";
	return undefined;
}

/** Strips the leading yes/no word and its separator: "Yes — enable it" → "enable it". */
function yesNoRemainder(label: string, word: "yes" | "no"): string {
	return label
		.replace(word === "yes" ? AFFIRMATIVE_RE : NEGATIVE_RE, "")
		.replace(/^[\s,;:.\-–—?!]+/, "")
		.trim();
}

/**
 * Canonicalizes a two-option yes/no question so its option labels are exactly
 * "Yes"/"No" (keeping a "(Recommended)" marker and the model's option order).
 * Models spell the choice out in the label ("Yes, enable caching") or reach
 * for dialog-style pairs ("OK"/"Cancel", "Confirm"/"Decline"), and the label
 * is what every host renders as the button; the stripped nuance fills the
 * description when the model left it empty. Questions with other option
 * counts, pairs without exactly one affirmative and one negative label, and
 * multiSelect questions pass through untouched (the same array when nothing
 * changed).
 */
export function normalizeYesNoOptions(questions: AskUserQuestion[]): AskUserQuestion[] {
	let changed = false;
	const normalized = questions.map((question) => {
		if (question.multiSelect === true || question.options.length !== 2) return question;
		const [first, second] = question.options;
		const firstWord = yesNoWord(first.label);
		const secondWord = yesNoWord(second.label);
		const pair: { option: AskUserOption; word: "yes" | "no" }[] | undefined =
			(firstWord === "yes" && secondWord === "no") || (firstWord === "no" && secondWord === "yes")
				? [
						{ option: first, word: firstWord },
						{ option: second, word: secondWord },
					]
				: undefined;
		if (!pair) return question;
		changed = true;
		return {
			...question,
			options: pair.map(({ option, word }) => {
				const label = word === "yes" ? "Yes" : "No";
				return {
					label: RECOMMENDED_RE.test(option.label) ? `${label} (Recommended)` : label,
					description: option.description.trim() !== "" ? option.description : yesNoRemainder(option.label, word),
				};
			}),
		};
	});
	return changed ? normalized : questions;
}

/** Serialize the answers into the tool-result text the model reads. */
export function formatAnswers(questions: AskUserQuestion[], answers: AskUserAnswers): string {
	const parts = questions.map((q) => {
		const answer = answers[q.question] ?? "(no answer)";
		return `"${q.question}"="${answer}"`;
	});
	return `User has answered your questions: ${parts.join(", ")}. You can now continue with the user's answers in mind.`;
}
