# @roam-agent/roam-hub

Named profiles for the pi coding agent: provider, up to 3 models, thinking level, API token, and base URL, switched at launch.

Profiles are stored in `~/.pi/profiles.json` (mode 0600). At launch, a profile is **materialized** into `~/.pi/pi-hub/profiles/<name>/`, which holds only the profile's own files:

- `auth.json` — the profile's `api_key` entry under its provider. When the profile has no token the file is left untouched (not deleted), so credentials written by a provider login (`profile add <name> -p <provider>`, via the injected `login` hook — typically OAuth entries) survive every re-materialization at launch.
- `settings.json` — the profile layer of the runtime settings stack, not a copy of the agent settings: roam's settings manager (packages/plus) reads both files live and deep-merges them at runtime, profile wins. The file therefore only carries the profile-scoped keys pi persists under a profile (`defaultProvider`/`defaultModel`/`defaultThinkingLevel` — a `profile.thinking` declaration re-applies the thinking level at materialization), the profile's `settings` overrides, and the `skills` insurance from `~/.pi/settings.json`. General keys baked into profile copies by earlier hub versions are pruned at materialization — moved into the agent settings.json when it lacks them, dropped when it has it (legacy `packages` edits are first adopted into the source via `packages.snapshot.json`).
- `models.json` — `baseUrl` override for the profile's provider
- `model-input.json` / `packages.snapshot.json` — hub's own bookkeeping for the same layer
- nothing else. Everything a run reads or writes — instructions, memory, tasks, sub-agent types, themes, prompts, tools, extensions, package checkouts, MCP config, extension state, trust decisions, session transcripts — lives in the shared agent dir and is not per profile.

The run itself stays on the shared agent dir: the CLI sets `ROAM_PROFILE_DIR` instead of moving `PI_CODING_AGENT_DIR`, and packages/plus redirects exactly those files (settings.json, auth.json, models.json, model-input.json, the packages snapshot) to the profile dir. Earlier versions pointed `PI_CODING_AGENT_DIR` at the profile and aliased every machine entry into it with symlinks; `retireProfileShare` removes what those builds left behind on the next materialization (links into the source dir are unlinked, a profile-only entry is adopted into the source when the source lacks the name, a name conflict is left in place).

This package is a library: it exposes profile CRUD, the materializer, launch resolution (`resolveLaunch`), and subcommand dispatch (`dispatchHubCommand`). The roam CLI (`packages/plus-cli`) wires these behind `roam profile …`, `roam use` / `roam unuse`, and the `roam --as <name>` flag. No default profile means plain pi (`roam unuse` clears the default).

Launch resolution order: `--as <name>` > the directory's remembered profile > the stored default > plain pi. Every profile launch is recorded per working directory (`directories` in `profiles.json`, via `recordDirectoryProfile`), so a plain `roam` from a directory reuses the profile its last session there ran under; `--as` overrides and re-records. Memories of removed profiles are pruned (`profile remove`) or remapped (`profile rename`); a stale entry pointing at a missing profile is ignored, not an error.

Hub is dependency-free and cannot run a provider login itself, so `dispatchHubCommand(args, options)` accepts an injected `login` hook (`HubCommandOptions`): when `profile add <name> -p <provider>` carries no credential, or when `profile add`/`profile update` pass `--sign-in`, the profile is saved and materialized first, then the caller-provided login runs against the profile's agent dir (the roam CLI injects the pi model-runtime OAuth/API-key flow). The hook resolves with a `HubLoginResult` and signing in overwrites the profile token: an api-key login stores the key it produced as `profile.token`; an OAuth login (no single key to store) clears the field, so the materializer leaves the OAuth entry in the profile's `auth.json` alone on later launches. A cancelled or failed login keeps the profile (and its previous credentials) and reports how to retry. The promise `dispatchHubCommand` returns is only for this path; invalid usage still throws synchronously.

## State files and env overrides

| Path                                | Env override          |
| ----------------------------------- | --------------------- |
| `~/.pi/profiles.json`               | `PI_HUB_PROFILES_FILE` |
| `~/.pi/pi-hub/profiles/<name>/`     | `PI_HUB_DIR`          |
| `~/.pi` (base for defaults)         | `PI_HUB_PI_DIR`       |
| `~/.pi/pi-hub/logs/`                | `PI_HUB_DIR`          |

The source agent dir defaults to `~/.pi/agent` and honours `PI_CODING_AGENT_DIR`, same as pi.
