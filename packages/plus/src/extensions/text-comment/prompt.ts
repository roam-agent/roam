/**
 * Model-facing copy for the `text_comment` tool: the description, the system
 * prompt snippet, and the guidelines that teach anchoring.
 */

export const TEXT_COMMENT_DESCRIPTION =
	"Show a passage of text with explanation comments rendered beside the spans they explain. Use it when someone asks what a passage means, asks for a clause, config block, or code excerpt to be explained, or when a review needs the reasoning placed next to the exact words. Also use it instead of pasting bare code blocks whenever you would add explanations alongside the code.";

export const TEXT_COMMENT_SNIPPET = `- text_comment({ title?, source?, format?, text, comments: [{anchor, occurrence?, kind, summary, body?}] }) — explain a passage by anchoring short comments to exact substrings, rendered beside the text`;

export const TEXT_COMMENT_GUIDELINES = [
	"Use text_comment instead of quoting a passage and explaining it below when the explanation belongs to specific words.",
	'When the user asks to see code (e.g. "show me the code") and you will comment on it, prefer text_comment over plain code blocks — the commentary belongs beside the spans it explains.',
	"Copy text exactly as it appears (or as the user quoted it). Every comments[].anchor must be an exact substring of text, including punctuation and case; keep anchors as short as they can be while still matching once.",
	"If an anchor occurs more than once in text, set occurrence (1-based) to pick the intended match.",
	"Keep summary to a single short line: it renders in a narrow gutter beside the passage. Put detail in body, which shows when the block is expanded.",
	"Pick kind by what the comment does: term explains a defined word or phrase, note adds context, risk flags a caveat, exception, or something that could bite.",
	"Set source to where the text comes from (file and line, document and page, URL) when known.",
	"Do not repeat the passage in your reply after calling text_comment; add only what the block cannot show.",
];
