/**
 * Classification of profile model ids pi's catalog does not know into custom
 * model definitions, shared by the pi-plus CLI launch path and the pi-plus-sdk
 * materialization path (packages/plus-api/src/profiles.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { AGENT_DIR, type CustomModel, type ModelEntry, type Profile, profileDirFor } from "@roam-agent/roam-hub";

// --- Automatic custom-model classification --------------------------------
//
// A profile model id that pi's catalog does not know stays unresolvable at
// runtime: session creation silently falls back to another model and the
// model picker shows the specified model as "(unavailable)". Plain ids can
// reach materialization two ways — desktop saves store plain ids, and the CLI
// launch path re-materializes whatever profiles.json holds — so classify here
// at materialization time instead of only when the CLI saves a profile.
// profiles.json keeps the plain ids — only the materialized models.json
// carries the definitions, where pi registers them as regular models of the
// provider (available in the picker and picked as the session model like any
// catalogue model).
//
// pi's own defaults for a custom model (provider-composer modelFromJson) are
// input: ["text"] and reasoning: false. Both silently degrade the model:
// images a gateway model would accept are dropped, and the thinking-level
// selector collapses to just "off" (getSupportedThinkingLevels returns
// ["off"] when reasoning is false). A model pi's catalog does not know is
// much more often a full multimodal reasoning chat model behind a gateway
// than a text-only non-reasoning one, so unknown models default to
// input: ["text", "image"] and reasoning: true here. The per-profile
// model-input.json file (MODEL_INPUT_FILE) overrides either field per model
// id; an explicit field on a profiles.json definition sits between the two in
// precedence: model-input.json > definition field > the defaults.
// The override file only covers models pi does not know: for a catalog model,
// a models.json `models` entry would REPLACE the catalog entry
// (provider-composer modelFromJson starts from hard defaults, not the catalog
// facts), so changing a catalog model's facts needs pi's modelOverrides
// mechanism, which materialization does not write. The file may also
// introduce models the profile does not declare at all (see below).

/** Profile-dir file pinning input modalities and reasoning per unknown model id: { "<model-id>": { "input"?: ["text", "image"], "reasoning"?: true } }. */
export const MODEL_INPUT_FILE = "model-input.json";

const DEFAULT_INPUT: ("text" | "image")[] = ["text", "image"];
const DEFAULT_REASONING = true;
const INPUT_MODALITIES = new Set<string>(["text", "image"]);

type ModelInput = ("text" | "image")[];

interface ModelOverride {
	input?: ModelInput;
	reasoning?: boolean;
}

function storeCatalogModelIds(provider: string): string[] {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, "models-store.json"), "utf8"));
		if (!raw || typeof raw !== "object") return [];
		const entry = (raw as Record<string, unknown>)[provider];
		if (!entry || typeof entry !== "object") return [];
		const models = (entry as { models?: unknown }).models;
		if (!Array.isArray(models)) return [];
		return models
			.filter(
				(m): m is { id: string } => !!m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string",
			)
			.map((m) => m.id);
	} catch {
		return [];
	}
}

// User overrides for the default input modalities and reasoning, read from
// the profile's model-input.json. Tolerates a missing or malformed file (the
// profile dir is materialized on every launch and the file is optional
// hand-maintained content): fields that do not validate are dropped (input
// must be a non-empty array of "text"/"image", reasoning a boolean), and an
// entry left with neither field is kept — introducing a model with the
// defaults is a valid use of the file.
function readModelInputOverrides(profileName: string | undefined): Record<string, ModelOverride> {
	if (!profileName) return {};
	const file = path.join(profileDirFor(profileName), MODEL_INPUT_FILE);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return {};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const overrides: Record<string, ModelOverride> = {};
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const override: ModelOverride = {};
		const input = (value as { input?: unknown }).input;
		if (Array.isArray(input) && input.length > 0 && input.every((m) => INPUT_MODALITIES.has(m))) {
			override.input = input as ModelInput;
		}
		const reasoning = (value as { reasoning?: unknown }).reasoning;
		if (typeof reasoning === "boolean") override.reasoning = reasoning;
		overrides[id] = override;
	}
	return overrides;
}

// Field-wise comparison of a definition's declared input (unknown: it comes
// from user JSON) against the resolved value — no serialized comparisons.
function sameInput(declared: unknown, resolved: ModelInput): boolean {
	return Array.isArray(declared) && declared.length === resolved.length && declared.every((m, i) => m === resolved[i]);
}

// A definition for a model pi does not know: the file's values win over the
// definition's own fields, which win over the multimodal-reasoning defaults.
// Declared fields are user JSON (CustomModel has an unknown index signature);
// they pass through to pi's models.json schema, which validates them, so a
// present field is trusted here and absent means "use the default".
function resolveDefinition(
	entry: CustomModel | undefined,
	id: string,
	override: ModelOverride | undefined,
): CustomModel {
	const input = override?.input ?? (entry?.input !== undefined ? (entry.input as ModelInput) : DEFAULT_INPUT);
	const reasoning =
		override?.reasoning ?? (entry?.reasoning !== undefined ? (entry.reasoning as boolean) : DEFAULT_REASONING);
	if (entry && sameInput(entry.input, input) && entry.reasoning === reasoning) return entry;
	return { ...entry, id, name: entry?.name ?? id, input, reasoning };
}

export function withAutoCustomModels(profile: Profile, profileName?: string): Profile {
	const provider = profile.provider;
	if (!provider) return profile;
	const profileModels = profile.models ?? [];

	const inputOverrides = readModelInputOverrides(profileName);
	const builtinProvider = getBuiltinProviders().find((p) => p === provider);
	const builtinIds = new Set(builtinProvider ? getBuiltinModels(builtinProvider).map((m) => m.id) : []);
	const storeIds = new Set(storeCatalogModelIds(provider));

	let changed = false;
	const seenIds = new Set<string>();
	const models: ModelEntry[] = profileModels.map((entry) => {
		if (typeof entry !== "string") {
			seenIds.add(entry.id);
			const resolved = resolveDefinition(entry, entry.id, inputOverrides[entry.id]);
			if (resolved === entry) return entry;
			changed = true;
			return resolved;
		}
		seenIds.add(entry);
		// Qualified "provider/model" ids are resolved by the runtime itself.
		if (entry.includes("/")) return entry;
		if (builtinIds.has(entry) || storeIds.has(entry)) return entry;
		changed = true;
		const definition = resolveDefinition(undefined, entry, inputOverrides[entry]);
		// pi's custom-model loader throws when it cannot derive an api dialect
		// for the provider; that only happens for a provider with no catalogue
		// at all (neither builtin nor fetched), where a custom baseUrl speaks
		// OpenAI-style by convention.
		if (!builtinProvider && storeIds.size === 0) definition.api = "openai-completions";
		return definition;
	});
	// The file may also introduce models the profile does not declare at all:
	// each remaining id becomes a custom definition. An entry naming a catalog
	// model is skipped — adding it here would REPLACE the catalog facts
	// (provider-composer modelFromJson starts from hard defaults), and a
	// qualified "provider/model" id resolves by itself.
	for (const [id, override] of Object.entries(inputOverrides)) {
		if (seenIds.has(id) || id.includes("/") || builtinIds.has(id) || storeIds.has(id)) continue;
		changed = true;
		const definition = resolveDefinition(undefined, id, override);
		if (!builtinProvider && storeIds.size === 0) definition.api = "openai-completions";
		models.push(definition);
	}
	return changed ? { ...profile, models } : profile;
}
