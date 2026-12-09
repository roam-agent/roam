/**
 * Available models for an agent dir or stored profile: the data behind
 * `roam --list-models` and `roam --as <profile> --list-models`. The CLI
 * printer lives inside coding-agent and writes to stdout, so this module
 * returns the same models and the same text instead. Hosts pick the form
 * they need: `listAvailableModels` for a native picker, `formatModelList`
 * for output matching the CLI.
 *
 * Deliberately narrow: availability, fuzzy search and the CLI's table.
 * Building a runtime for a host (login, checkAuth) stays with
 * ModelRuntime, which the SDK re-exports.
 */

import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { getAgentDir, ModelRuntime } from "../../coding-agent/src/index.ts";
import { formatNoModelsAvailableMessage } from "../../plus/src/coding-agent/core/auth-guidance.ts";
import { findProfile, materializeProfile } from "./profiles.ts";

/** Where {@link listAvailableModels} reads credentials and model config from. */
export interface ListModelsOptions {
	/** Stored profile name. Its dir is materialized on every call, exactly as
	 *  `roam --as <profile>` does, so the profile's provider token, models.json
	 *  and model-input.json overrides all apply. */
	profile?: string;
	/** Explicit agent dir; wins over `profile`. Defaults to pi's agent dir. */
	agentDir?: string;
	/** Let the model catalog refresh over the network during init (the CLI
	 *  keeps this off). */
	allowModelNetwork?: boolean;
	/** Cancels the catalog and availability refresh. */
	signal?: AbortSignal;
}

/** The models pi offers for that agent dir or profile, credential-filtered
 *  and deduplicated, in registry order. Filter and order them with
 *  {@link searchModels}. */
export async function listAvailableModels(options: ListModelsOptions = {}): Promise<readonly Model<Api>[]> {
	const agentDir = resolveModelsAgentDir(options);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: options.allowModelNetwork === true,
		signal: options.signal,
	});
	return await modelRuntime.getAvailable(undefined, { signal: options.signal });
}

/** Filter and order models exactly as `roam --list-models <search>` does:
 *  fuzzy match over the scoped search text, sorted by provider, rank, id.
 *  Without a search the list is only sorted. */
export function searchModels(models: readonly Model<Api>[], search?: string): readonly Model<Api>[] {
	const selected = search
		? fuzzyFilter(
				[...models],
				search,
				(model) => `${model.provider} ${model.id}${model.label ? ` ${model.label}` : ""}`,
			)
		: [...models];
	return selected.sort(
		(a, b) => a.provider.localeCompare(b.provider) || (a.rank ?? 0) - (b.rank ?? 0) || a.id.localeCompare(b.id),
	);
}

/** The text `roam --list-models` prints for these models: a header plus one
 *  aligned row per model, the CLI's guidance when there are no models at
 *  all, or `No models matching "<search>"` when only the search is empty. */
export function formatModelList(models: readonly Model<Api>[], search?: string): string {
	if (models.length === 0) return formatNoModelsAvailableMessage();
	const selected = searchModels(models, search);
	if (selected.length === 0) return `No models matching "${search}"`;
	const rows = selected.map((model) => ({
		provider: model.provider,
		model: model.id,
		context: formatTokenCount(model.contextWindow),
		maxOut: formatTokenCount(model.maxTokens),
		thinking: model.reasoning ? "yes" : "no",
		images: model.input.includes("image") ? "yes" : "no",
	}));
	const headers = {
		provider: "provider",
		model: "model",
		context: "context",
		maxOut: "max-out",
		thinking: "thinking",
		images: "images",
	};
	const width = (key: keyof typeof headers) => Math.max(headers[key].length, ...rows.map((row) => row[key].length));
	const columns = (values: typeof headers) =>
		(Object.keys(headers) as (keyof typeof headers)[]).map((key) => values[key].padEnd(width(key))).join("  ");
	return [columns(headers), ...rows.map(columns)].join("\n");
}

function formatTokenCount(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
	}
	if (count >= 1_000) {
		const thousands = count / 1_000;
		return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
	}
	return count.toString();
}

/** `profile` is materialized so credential and catalog changes show up, as
 *  the CLI does before listing; `agentDir` is used as given. */
function resolveModelsAgentDir(options: ListModelsOptions): string {
	if (options.agentDir !== undefined) return options.agentDir;
	if (options.profile === undefined) return getAgentDir();
	const profile = findProfile(options.profile);
	if (profile === undefined) throw new Error(`Profile '${options.profile}' not found.`);
	return materializeProfile(options.profile, profile);
}
