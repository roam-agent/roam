/**
 * RPC-mode fallback for ask_user: the RPC UI context supports select/confirm/
 * input but not custom components, so questions are asked sequentially with
 * the built-in dialogs. Returns undefined when the host cancels any dialog.
 *
 * A host that can draw a real question card implements `ui.askQuestion` and
 * gets the whole question — header, options with their descriptions, progress
 * through the call — instead of a bare list of labels; the sequential dialogs
 * below stay as the fallback for hosts that only speak select/confirm.
 */

import type { ExtensionContext } from "../../../../coding-agent/src/core/extensions/types.ts";
import type { AskQuestionAnswer, AskQuestionDialogUI } from "./dialogs.ts";
import type { AskUserAnswers, AskUserQuestion } from "./schema.ts";
import { OTHER_LABEL } from "./schema.ts";

/** The question card, when the host implements it. */
function questionCard(ctx: ExtensionContext): AskQuestionDialogUI["askQuestion"] | undefined {
	return (ctx.ui as typeof ctx.ui & Partial<AskQuestionDialogUI>).askQuestion;
}

export async function askViaRpcDialogs(
	ctx: ExtensionContext,
	questions: AskUserQuestion[],
): Promise<AskUserAnswers | undefined> {
	const askQuestion = questionCard(ctx);
	if (askQuestion) {
		return askWithCard(askQuestion.bind(ctx.ui), questions);
	}
	const answers: AskUserAnswers = {};
	for (const question of questions) {
		if (question.multiSelect === true) {
			const chosen: string[] = [];
			for (const option of question.options) {
				const include = await ctx.ui.confirm(question.header, `Include "${option.label}"?`);
				if (include) chosen.push(option.label);
			}
			const extra = await ctx.ui.input(question.header, "Additional free-text answer (empty for none)");
			if (extra === undefined) return undefined;
			if (extra.trim() !== "") chosen.push(extra.trim());
			if (chosen.length === 0) return undefined; // host gave no answer at all
			answers[question.question] = chosen.join(", ");
			continue;
		}
		const labels = question.options.map((option) => option.label);
		const choice = await ctx.ui.select(`${question.header}: ${question.question}`, [...labels, OTHER_LABEL]);
		if (choice === undefined) return undefined;
		if (choice === OTHER_LABEL) {
			const text = await ctx.ui.input(question.header, "Your answer");
			if (text === undefined || text.trim() === "") return undefined;
			answers[question.question] = text.trim();
			continue;
		}
		answers[question.question] = choice;
	}
	return answers;
}

/**
 * One card per question, carrying everything the tool knows. A skipped
 * question is not an unanswered one: the card returns an empty answer for it
 * and the call moves on, so `answers` simply has no entry for that question.
 */
async function askWithCard(
	askQuestion: AskQuestionDialogUI["askQuestion"],
	questions: AskUserQuestion[],
): Promise<AskUserAnswers | undefined> {
	const answers: AskUserAnswers = {};
	for (let i = 0; i < questions.length; i += 1) {
		const question = questions[i]!;
		const answer: AskQuestionAnswer | undefined = await askQuestion({
			header: question.header,
			question: question.question,
			index: i + 1,
			total: questions.length,
			multiSelect: question.multiSelect === true,
			options: question.options.map((option) => ({
				label: option.label,
				description: option.description,
			})),
		});
		if (answer === undefined) return undefined; // the whole call was dismissed
		const text = answer.text?.trim();
		const picked = answer.labels?.filter((label) => label.trim() !== "") ?? [];
		if (picked.length > 0) {
			answers[question.question] = text ? `${picked.join(", ")}, ${text}` : picked.join(", ");
			continue;
		}
		if (text) {
			answers[question.question] = text;
			continue;
		}
		if (answer.label && answer.label.trim() !== "") {
			answers[question.question] = answer.label;
		}
		// Skipped: no entry, and the next question still gets asked.
	}
	return answers;
}
