/**
 * Wrapper for packages/coding-agent/src/core/auth-storage.ts.
 *
 * Pass-through re-export plus a one-time patch of the static factory
 * `AuthStorage.create` so its no-argument default resolves the profile's
 * auth.json when a hub profile is active (see ./profile-settings.ts).
 *
 * Why here: the CLI's credential commands (`--auth-check`, `--print-credential`
 * in coding-agent main.ts) and any embedder construct credentials with
 * `AuthStorage.create()` and no path. The upstream default is
 * `join(getAgentDir(), "auth.json")`, and under a profile the agent dir is the
 * SHARED dir — credentials are the profile's. Callers that pass a path (the
 * desktop's per-tab runtime, the hub login) keep it.
 */

import { AuthStorage as UpstreamAuthStorage } from "../../../../coding-agent/src/core/auth-storage.ts";
import { getProfileAuthPath } from "./profile-settings.ts";

export * from "../../../../coding-agent/src/core/auth-storage.ts";

const upstreamCreate = UpstreamAuthStorage.create.bind(UpstreamAuthStorage);

UpstreamAuthStorage.create = (authPath?: string) => upstreamCreate(authPath ?? getProfileAuthPath());
