import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The SDK list is only useful if it is the CLI's list: same availability,
// same fuzzy search, same table. These tests pin the twin of
// packages/coding-agent/src/cli/list-models.ts and run against temp agent
// dirs so the developer's own credentials never leak in.

type ModelsModule = typeof import("../src/models.ts");

describe("model listing", () => {
	let tmp: string;
	let agentDir: string;
	let hubDir: string;
	let piDir: string;
	let models: ModelsModule;

	function chatModel(overrides: Partial<Model<Api>> & { provider: string; id: string }): Model<Api> {
		return {
			name: overrides.id,
			api: "openai-completions",
			baseUrl: "https://example.invalid/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
			reasoning: false,
			...overrides,
		} as Model<Api>;
	}

	function profileDir(profileName: string): string {
		return path.join(hubDir, "profiles", profileName);
	}

	beforeAll(async () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plus-api-models-"));
		agentDir = path.join(tmp, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_HUB_PI_DIR = path.join(tmp, "pi");
		fs.mkdirSync(path.join(agentDir), { recursive: true });
		// A provider pi's catalogue does not know, defined the way a hand-written
		// models.json would define it, with the key inline so availability holds
		// without a login.
		fs.writeFileSync(
			path.join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"listing-test": {
						name: "Listing Test",
						baseUrl: "https://listing.example/v1",
						api: "openai-completions",
						apiKey: "sk-test",
						models: [
							{
								id: "listing-small",
								name: "Listing Small",
								input: ["text"],
								contextWindow: 32_000,
								maxTokens: 4_096,
							},
							{
								id: "listing-large",
								name: "Listing Large",
								input: ["text", "image"],
								reasoning: true,
								contextWindow: 200_000,
								maxTokens: 64_000,
							},
						],
					},
				},
			}),
		);
		models = await import("../src/models.ts");
		// hub/config.ts: profiles.json sits in PI_DIR, materialized dirs under PI_DIR/pi-hub.
		hubDir = path.join(tmp, "pi", "pi-hub");
		piDir = path.join(tmp, "pi");
	});

	afterAll(() => {
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_HUB_PI_DIR;
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	describe("listAvailableModels", () => {
		it("lists an agent dir's models with their metadata", async () => {
			const available = await models.listAvailableModels({ agentDir });
			const ids = available.map((model) => model.id);
			expect(ids).toContain("listing-small");
			expect(ids).toContain("listing-large");
			const large = available.find((model) => model.id === "listing-large");
			expect(large).toMatchObject({ provider: "listing-test", reasoning: true, contextWindow: 200_000 });
		});

		it("materializes a stored profile before listing, like `roam --as <profile>`", async () => {
			// The catalogue knows the provider but only lists glm-5.2, so the
			// profile's own ids become custom definitions in models.json.
			fs.writeFileSync(
				path.join(agentDir, "models-store.json"),
				JSON.stringify({
					"qwen-token-plan-cn": { models: [{ id: "glm-5.2", api: "openai-completions" }], checkedAt: 0 },
				}),
			);
			const profile = {
				provider: "qwen-token-plan-cn",
				url: "https://proxy.example/v1",
				token: "sk-test",
				model: "citauto-deepseek-v4.1-flash",
				models: ["citauto-deepseek-v4.1-flash"],
			};
			fs.mkdirSync(piDir, { recursive: true });
			fs.writeFileSync(
				path.join(piDir, "profiles.json"),
				JSON.stringify({ current: "kimi-test", profiles: { "kimi-test": profile } }),
			);
			const available = await models.listAvailableModels({ profile: "kimi-test" });
			expect(available.map((model) => model.id)).toContain("citauto-deepseek-v4.1-flash");
			// Materialization is what makes the profile's token visible to pi.
			expect(fs.existsSync(path.join(profileDir("kimi-test"), "auth.json"))).toBe(true);
		});

		it("rejects an unknown profile", async () => {
			await expect(models.listAvailableModels({ profile: "nope" })).rejects.toThrow("Profile 'nope' not found.");
		});
	});

	describe("searchModels", () => {
		it("sorts by provider, then rank, then id", () => {
			const ordered = models.searchModels([
				chatModel({ provider: "b", id: "second" }),
				chatModel({ provider: "a", id: "late", rank: 2 }),
				chatModel({ provider: "a", id: "early", rank: 1 }),
			]);
			expect(ordered.map((model) => model.id)).toEqual(["early", "late", "second"]);
		});

		it("fuzzy-matches provider, id and label", () => {
			const catalogue = [
				chatModel({ provider: "anthropic", id: "claude-sonnet-4-5" }),
				chatModel({ provider: "openai", id: "gpt-5" }),
				chatModel({ provider: "roam", id: "some-model", label: "preset" }),
			];
			expect(models.searchModels(catalogue, "claude").map((model) => model.id)).toEqual(["claude-sonnet-4-5"]);
			expect(models.searchModels(catalogue, "anthro").length).toBe(1);
			expect(models.searchModels(catalogue, "preset").map((model) => model.id)).toEqual(["some-model"]);
		});

		it("does not mutate the input list", () => {
			const input = [chatModel({ provider: "b", id: "beta" }), chatModel({ provider: "a", id: "alpha" })];
			models.searchModels(input);
			expect(input.map((model) => model.id)).toEqual(["beta", "alpha"]);
		});
	});

	describe("formatModelList", () => {
		const catalogue = [
			chatModel({ provider: "openai", id: "gpt-5", contextWindow: 400_000, maxTokens: 128_000, reasoning: true }),
			chatModel({
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				contextWindow: 200_000,
				maxTokens: 64_000,
				input: ["text", "image"],
			}),
			chatModel({ provider: "local", id: "tiny", contextWindow: 8_000, maxTokens: 1_500 }),
		];

		it("renders the CLI's header and aligned rows", () => {
			const lines = models
				.formatModelList(catalogue)
				.split("\n")
				.map((line) => line.trimEnd());
			expect(lines[0]).toMatch(/^provider\s+model\s+context\s+max-out\s+thinking\s+images$/);
			expect(lines).toHaveLength(4);
			expect(lines[1]).toMatch(/^anthropic\s+claude-sonnet-4-5\s+200K\s+64K\s+no\s+yes$/);
			expect(lines[2]).toMatch(/^local\s+tiny\s+8K\s+1\.5K\s+no\s+no$/);
			expect(lines[3]).toMatch(/^openai\s+gpt-5\s+400K\s+128K\s+yes\s+no$/);
		});

		it("applies the search the way `--list-models <search>` does", () => {
			const text = models.formatModelList(catalogue, "gpt");
			expect(text.split("\n").map((line) => line.trimEnd())).toEqual([
				expect.stringMatching(/^provider/),
				expect.stringMatching(/^openai\s+gpt-5\s/),
			]);
		});

		it("prints the CLI's guidance when nothing is available", () => {
			expect(models.formatModelList([])).toMatch(/^No models available\. /);
		});

		it("reports an empty search result", () => {
			expect(models.formatModelList(catalogue, "zzz")).toBe('No models matching "zzz"');
		});
	});
});
