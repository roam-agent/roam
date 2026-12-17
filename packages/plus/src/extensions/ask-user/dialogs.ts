/**
 * The question card a host may draw instead of a bare list of labels.
 *
 * ask_user questions carry reading — a header chip, a sentence worth thinking
 * about, and a line under each option saying what it means — and the plain
 * `select(title, options)` channel throws all of it away. A host that can draw
 * the card implements `askQuestion` and gets the whole question; one that
 * cannot (the TUI, a bare embed) keeps the sequential select/confirm fallback.
 */

/** One row of the card. */
export interface AskQuestionOption {
	/** The answer this row gives. A trailing "(Recommended)" is drawn as a chip. */
	label: string;
	/** One line under the label: what picking it means. */
	description?: string;
}

/** The question, with everything the card needs to draw it. */
export interface AskQuestionRequest {
	/** The tool's short header, e.g. "Import mode". */
	header: string;
	/** The question itself. */
	question: string;
	/** 1-based position among the questions asked in one call. */
	index?: number;
	/** How many questions the call asks, for "question 1 of 2". */
	total?: number;
	/** More than one row may be chosen. */
	multiSelect?: boolean;
	options: AskQuestionOption[];
}

/**
 * What the card returned. `undefined` means the question was not answered at
 * all (the host cancelled the whole call); an empty object means the user
 * skipped this question and the next one should be asked.
 */
export interface AskQuestionAnswer {
	/** The row that answered, as its original label. */
	label?: string;
	/** Free text typed or dictated instead of a row. */
	text?: string;
	/** Chosen rows, in display order, for a multi-select question. */
	labels?: string[];
}

/** Optional host capability: draw the question card. */
export interface AskQuestionDialogUI {
	askQuestion(request: AskQuestionRequest): Promise<AskQuestionAnswer | undefined>;
}

const RECOMMENDED_RE = /\s*\(\s*recommended\s*\)\s*$/i;

/**
 * "Rewrite in place (Recommended)" → "Rewrite in place". The marker is drawn
 * as a chip, so the label wants the words without it — while the *answer* must
 * stay the original label the tool reported.
 */
export function splitRecommended(label: string): { label: string; recommended: boolean } {
	const match = RECOMMENDED_RE.exec(label);
	if (!match) return { label, recommended: false };
	return { label: label.slice(0, match.index).trim(), recommended: true };
}
