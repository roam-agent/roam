/**
 * Tests for the skill tool (plus/src/coding-agent/core/tools/skill.ts): loads a
 * skill's SKILL.md body by name, frontmatter stripped, and reports unknown
 * names with the list of loaded skills.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../../../coding-agent/src/core/extensions/types.ts";
import {
	createSkillToolDefinition,
	type LoadableSkill,
	SkillCatalog,
} from "../../src/coding-agent/core/tools/skill.ts";

const noCtx = undefined as unknown as ExtensionToolContext;

function catalogWith(skills: LoadableSkill[]): SkillCatalog {
	const catalog = new SkillCatalog();
	catalog.attach(() => skills);
	return catalog;
}

function skillFile(content: string): LoadableSkill {
	const dir = mkdtempSync(join(tmpdir(), "plus-skill-tool-"));
	const filePath = join(dir, "SKILL.md");
	writeFileSync(filePath, content);
	return { name: "demo", description: "demo skill", filePath, baseDir: dir };
}

describe("skill tool", () => {
	it("returns the body without frontmatter and names the base dir", async () => {
		const skill = skillFile("---\nname: demo\ndescription: demo skill\n---\n\n# Steps\n\nDo the thing.\n");
		const tool = createSkillToolDefinition(catalogWith([skill]));
		const result = await tool.execute("call-1", { name: "demo" }, undefined, undefined, noCtx);

		const text = result.content[0];
		expect(text.type).toBe("text");
		if (text.type !== "text") throw new Error("expected text");
		expect(text.text).toContain(`Skill: demo at ${skill.filePath}`);
		expect(text.text).toContain(`References are relative to ${skill.baseDir}.`);
		expect(text.text).toContain("# Steps");
		expect(text.text).not.toContain("description: demo skill");
		expect(result.details).toEqual({ name: "demo", location: skill.filePath });
	});

	it("throws with the available skill names for an unknown skill", async () => {
		const tool = createSkillToolDefinition(catalogWith([skillFile("# body\n")]));
		await expect(tool.execute("call-1", { name: "missing" }, undefined, undefined, noCtx)).rejects.toThrow(
			/Unknown skill "missing"\. Available skills: demo\./,
		);
	});

	it("reports an empty catalog plainly", async () => {
		const tool = createSkillToolDefinition(catalogWith([]));
		await expect(tool.execute("call-1", { name: "missing" }, undefined, undefined, noCtx)).rejects.toThrow(
			/no skills are loaded in this session/,
		);
	});

	it("reports an unreadable skill file instead of throwing a raw fs error", async () => {
		const tool = createSkillToolDefinition(
			catalogWith([{ name: "demo", filePath: "/nonexistent/SKILL.md", baseDir: "/nonexistent" }]),
		);
		await expect(tool.execute("call-1", { name: "demo" }, undefined, undefined, noCtx)).rejects.toThrow(
			/Failed to read skill "demo" at \/nonexistent\/SKILL\.md/,
		);
	});

	it("resolves names late, so a catalog attached after construction still works", async () => {
		const skill = skillFile("# body\n");
		const catalog = new SkillCatalog();
		const tool = createSkillToolDefinition(catalog);
		await expect(tool.execute("call-1", { name: "demo" }, undefined, undefined, noCtx)).rejects.toThrow(
			/Unknown skill "demo"/,
		);
		catalog.attach(() => [skill]);
		await expect(tool.execute("call-2", { name: "demo" }, undefined, undefined, noCtx)).resolves.toBeDefined();
	});
});
