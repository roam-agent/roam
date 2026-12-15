/**
 * Wrapper for packages/coding-agent/src/core/model-runtime.ts.
 *
 * Pass-through re-export plus a one-time patch of the static factory
 * ModelRuntime.create that redirects the two profile-scoped files when a hub
 * profile is active (see ./profile-settings.ts).
 *
 * Why the factory and not the callers: callers derive the paths as
 * `join(agentDir, "auth.json")` / `join(agentDir, "models.json")`, and under a
 * profile the agent dir is deliberately the SHARED dir — extensions, sessions,
 * packages and the model store all live there. Only credentials and model
 * declarations are the profile's. Patching the factory means the CLI, the SDK
 * and every embedder get that split without threading a second directory
 * through upstream code.
 *
 * A caller that passed its own paths keeps them: only paths that are absent or
 * resolve inside the shared agent dir (i.e. were derived from it) are
 * redirected, so a host serving several profiles from one process — the desktop
 * builds one runtime per tab — is never pulled onto the process-wide profile.
 * The catalog cache (`models-store.json`) is always shared: it is provider
 * metadata, and forking it per profile would refetch the catalog for each one.
 */

import { join, sep } from "node:path";
import {
	type CreateModelRuntimeOptions,
	ModelRuntime as UpstreamModelRuntime,
} from "../../../../coding-agent/src/core/model-runtime.ts";
import { resolvePath } from "../../../../coding-agent/src/utils/paths.ts";
import { getProfileFilesLocation, type ProfileFilesLocation } from "./profile-settings.ts";

export * from "../../../../coding-agent/src/core/model-runtime.ts";

/** True when `path` was derived from `dir` (the shared agent dir), so the profile may claim it. */
function derivedFrom(path: string | undefined, location: ProfileFilesLocation): boolean {
	if (path === undefined) return true;
	const resolved = resolvePath(path);
	return resolved === location.baseDir || resolved.startsWith(location.baseDir + sep);
}

const upstreamCreate = UpstreamModelRuntime.create.bind(UpstreamModelRuntime);

UpstreamModelRuntime.create = async (options: CreateModelRuntimeOptions = {}) => {
	const location = getProfileFilesLocation();
	if (!location) return upstreamCreate(options);
	return upstreamCreate({
		...options,
		authPath: derivedFrom(options.authPath, location) ? join(location.profileDir, "auth.json") : options.authPath,
		// `null` is upstream's "no models file at all" and must stay null.
		modelsPath:
			options.modelsPath === null
				? null
				: derivedFrom(options.modelsPath, location)
					? join(location.profileDir, "models.json")
					: options.modelsPath,
		modelsStorePath: derivedFrom(options.modelsStorePath, location)
			? join(location.baseDir, "models-store.json")
			: options.modelsStorePath,
	});
};
