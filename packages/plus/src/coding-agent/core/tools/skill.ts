/**
 * skill tool (roam).
 *
 * Reloads a skill's SKILL.md by name. Compaction recaps a first-use skill as
 * (name, location) and only dumps the body once that recap has itself been
 * summarized, so the body an agent needs again comes back through this tool
 * instead of being lost to the summary.
 *
 * The catalog is late-bound: the tool definition is built before the session
 * exists (custom tools are injected through the config), while the loaded
 * skills live on the session's resource loader.
 */

import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { defineTool } from "../../../../../coding-agent/src/core/extensions/types.ts";
import { stripFrontmatter } from "../../../../../coding-agent/src/utils/frontmatter.ts";

/** The subset of a loaded skill this tool needs. */
export interface LoadableSkill {
	name: string;
	description?: string;
	filePath: string;
	baseDir: string;
}

/** Late-bound view of the session's loaded skills. */
export class SkillCatalog {
	private source: (() => readonly LoadableSkill[]) | undefined;

	/** Binds the catalog to the session's resource loader (once, after construction). */
	attach(source: () => readonly LoadableSkill[]): void {
		this.source = source;
	}

	load(): readonly LoadableSkill[] {
		return this.source ? this.source() : [];
	}
}

const skillSchema = Type.Object({
	name: Type.String({ description: "Skill name, as listed in your available skills" }),
});

function unknownSkillMessage(name: string, skills: readonly LoadableSkill[]): string {
	if (skills.length === 0) return `Unknown skill "${name}": no skills are loaded in this session.`;
	const available = skills.map((skill) => skill.name).join(", ");
	return `Unknown skill "${name}". Available skills: ${available}.`;
}

export function createSkillToolDefinition(catalog: SkillCatalog) {
	return defineTool({
		name: "skill",
		label: "skill",
		description:
			"Load a skill's instructions by name. Use when a skill you used earlier is no longer in context (for example after a compaction) and you need its steps again.",
		promptSnippet: "reload a skill's instructions by name",
		parameters: skillSchema,
		async execute(_toolCallId, { name }) {
			const skills = catalog.load();
			const skill = skills.find((candidate) => candidate.name === name);
			if (!skill) throw new Error(unknownSkillMessage(name, skills));

			let body: string;
			try {
				body = stripFrontmatter(readFileSync(skill.filePath, "utf-8")).trim();
			} catch (error) {
				throw new Error(`Failed to read skill "${name}" at ${skill.filePath}: ${(error as Error).message}`);
			}

			return {
				content: [
					{
						type: "text" as const,
						text: `Skill: ${skill.name} at ${skill.filePath}\nReferences are relative to ${skill.baseDir}.\n\n${body}`,
					},
				],
				details: { name: skill.name, location: skill.filePath },
			};
		},
	});
}
