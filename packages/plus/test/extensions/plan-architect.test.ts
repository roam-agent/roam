/**
 * Tests for architect mode (plus/src/extensions/plan/architect.ts): the
 * layered "architectMode" settings reader (precedence, defaults, garbage
 * tolerance), the positional craftsman/sage/courier role mapping, and the
 * plan-mode swap decision (engage / record-only / restore / clear).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, it } from "vitest";
import type { ScopedModel } from "../../../coding-agent/src/core/model-resolver.ts";
import {
	decideArchitectSwap,
	readArchitectSettings,
	resolveArchitectRoles,
} from "../../src/extensions/plan/architect.ts";

const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

interface Fixture {
	projectDir: string;
	agentDir: string;
}

function fixture(): Fixture {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-architect-settings-"));
	const projectDir = path.join(base, "project");
	const agentDir = path.join(base, "agent");
	fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	process.env[ENV_AGENT_DIR] = agentDir;
	return { projectDir, agentDir };
}

function writeSettings(dir: string, value: unknown): void {
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ architectMode: value }), "utf8");
}

afterEach(() => {
	delete process.env[ENV_AGENT_DIR];
});

describe("readArchitectSettings", () => {
	it("returns defaults when no settings files exist", () => {
		const { projectDir } = fixture();
		assert.deepEqual(readArchitectSettings(projectDir), { enabled: false });
	});

	it("project settings win over agent dir settings", () => {
		const { projectDir, agentDir } = fixture();
		writeSettings(path.join(projectDir, ".pi"), { enabled: true });
		writeSettings(agentDir, { enabled: false });
		assert.equal(readArchitectSettings(projectDir).enabled, true);
	});

	it("agent dir settings apply when the project has none", () => {
		const { projectDir, agentDir } = fixture();
		writeSettings(agentDir, { enabled: true });
		assert.equal(readArchitectSettings(projectDir).enabled, true);
	});

	it("tolerates garbage values and falls back to defaults", () => {
		const { projectDir, agentDir } = fixture();
		writeSettings(path.join(projectDir, ".pi"), "yes");
		writeSettings(agentDir, { enabled: "yes" });
		assert.deepEqual(readArchitectSettings(projectDir), { enabled: false });
	});
});

function fakeModel(id: string): Model<any> {
	return { provider: "faux", id } as Model<any>;
}

function scoped(...models: Model<any>[]): ScopedModel[] {
	return models.map((model) => ({ model }));
}

describe("resolveArchitectRoles", () => {
	it("maps the first model to craftsman, the second to sage, the third to courier", () => {
		const [craftsman, sage, courier] = [fakeModel("craftsman"), fakeModel("sage"), fakeModel("courier")];
		const roles = resolveArchitectRoles(scoped(craftsman, sage, courier), craftsman);
		assert.equal(roles.craftsman, craftsman);
		assert.equal(roles.sage, sage);
		assert.equal(roles.courier, courier);
	});

	it("uses the second model as pure sage and the craftsman as courier with two models", () => {
		const [craftsman, sage] = [fakeModel("craftsman"), fakeModel("sage")];
		const roles = resolveArchitectRoles(scoped(craftsman, sage), craftsman);
		assert.equal(roles.craftsman, craftsman);
		assert.equal(roles.sage, sage);
		assert.equal(roles.courier, craftsman);
	});

	it("uses the only model for every role with one model (it is all)", () => {
		const only = fakeModel("only");
		const roles = resolveArchitectRoles(scoped(only), only);
		assert.equal(roles.craftsman, only);
		assert.equal(roles.sage, only);
		assert.equal(roles.courier, only);
	});

	it("falls back to the session model as craftsman with no declared scope", () => {
		const session = fakeModel("session");
		const roles = resolveArchitectRoles([], session);
		assert.equal(roles.craftsman, session);
		assert.equal(roles.sage, session);
		assert.equal(roles.courier, session);
	});
});

describe("decideArchitectSwap", () => {
	const craftsman = fakeModel("craftsman");
	const sage = fakeModel("sage");
	const three = scoped(craftsman, sage, fakeModel("courier"));

	it("does not engage when the setting is off", () => {
		const decision = decideArchitectSwap({
			enabled: false,
			planActive: true,
			scoped: three,
			current: craftsman,
			applied: false,
			appliedModel: undefined,
			prePlanModel: undefined,
		});
		assert.deepEqual(decision, { type: "none" });
	});

	it("engages with the sage when plan mode turns on", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: true,
			scoped: three,
			current: craftsman,
			applied: false,
			appliedModel: undefined,
			prePlanModel: undefined,
		});
		assert.deepEqual(decision, { type: "engage", sage, recordOnly: false });
	});

	it("engages record-only when the session already runs the sage", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: true,
			scoped: three,
			current: sage,
			applied: false,
			appliedModel: undefined,
			prePlanModel: undefined,
		});
		assert.deepEqual(decision, { type: "engage", sage, recordOnly: true });
	});

	it("is idempotent while the swap is applied", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: true,
			scoped: three,
			current: sage,
			applied: true,
			appliedModel: sage,
			prePlanModel: craftsman,
		});
		assert.deepEqual(decision, { type: "none" });
	});

	it("engages with the only model when a single-model profile is all roles", () => {
		const only = fakeModel("only");
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: true,
			scoped: scoped(only),
			current: only,
			applied: false,
			appliedModel: undefined,
			prePlanModel: undefined,
		});
		assert.deepEqual(decision, { type: "engage", sage: only, recordOnly: true });
	});

	it("restores the pre-plan model on exit when the swap switched and the model is unchanged", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: false,
			scoped: three,
			current: sage,
			applied: true,
			appliedModel: sage,
			prePlanModel: craftsman,
		});
		assert.deepEqual(decision, { type: "restore", model: craftsman });
	});

	it("restores unconditionally after a record-only engage", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: false,
			scoped: three,
			current: sage,
			applied: true,
			appliedModel: undefined,
			prePlanModel: sage,
		});
		assert.deepEqual(decision, { type: "restore", model: sage });
	});

	it("clears without switching when the user changed the model mid-plan", () => {
		const usersPick = fakeModel("users-pick");
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: false,
			scoped: three,
			current: usersPick,
			applied: true,
			appliedModel: sage,
			prePlanModel: craftsman,
		});
		assert.deepEqual(decision, { type: "clear" });
	});

	it("does nothing on exit when the swap never engaged", () => {
		const decision = decideArchitectSwap({
			enabled: true,
			planActive: false,
			scoped: three,
			current: craftsman,
			applied: false,
			appliedModel: undefined,
			prePlanModel: undefined,
		});
		assert.deepEqual(decision, { type: "none" });
	});
});
