# plus-api

Builds the **`roam-sdk`** npm package: pi with the roam override layer as an
embeddable library, for hosts that run pi in-process (e.g. a desktop app) instead of
running the `roam` CLI. The CLI counterpart is [`../plus-cli`](../plus-cli) (the
`roam` package); the shared override core is [`../plus`](../plus).

## Usage

```js
import { createPlusAgentSession } from "roam-sdk";

const { session } = await createPlusAgentSession({
	cwd: projectDir,
	ui: {
		select: async (title, options) => showPicker(title, options),
		confirm: async (title, message) => showConfirm(title, message),
		input: async (title, placeholder) => showInput(title, placeholder),
	},
	// Hosts without a pi CLI on PATH should exclude the subagent tool: it
	// launches a pi subprocess and could otherwise relaunch the host app.
	excludeTools: ["subagent"],
});
await session.prompt("Review this repository");
```

- The full roam layer is included: the compaction/context/reasoning overrides are
  baked into `api.js` by the shared bundle-time redirect plugin, and the twelve
  non-TUI roam extensions (subagent, tasks, memory, plan, ask-user, hooks,
  context-guard, recap, diagram, `/cd`, `/init`, web-search) are registered exactly as the CLI wrapper registers them, with one exception: tasks registers with `{ tui: false }`, so the ctrl+shift+t shortcut and the pinned widget stay out of SDK hosts — they render the list natively via `subscribeToTasks` (`refreshTasks(listId)` re-reads and notifies on demand); `/tasks` stays available and lists the tasks as a notification. The diagram capability is also exposed directly: `renderDiagramHtml(spec)` turns a node-edge `DiagramSpec` into a self-contained HTML/SVG document without a tool round-trip (`layoutDiagram`, the `Diagram*` types, and `DiagramError` are re-exported too). No CLI
  logic ships in this artifact: no hub command dispatch (`roam profile ...`), no
  completion, no roam help text, no banner/vim/tab-title/plain-tools.
- Profile management ships as a library: the curated `@roam-agent/roam-hub`
  surface is re-exported (`src/profiles.ts`) — `loadProfiles/findProfile/
  addProfile/addProfileModel/updateProfile/removeProfile/removeProfileModel/
  renameProfile/setDefaultProfile/clearDefaultProfile/getDefaultProfileName/
  setProfileDefaultModel` for
  `~/.pi/profiles.json`, and
  `materializeProfile/removeProfileDir/profileDirFor/AGENT_DIR/
  syncProfilePackagesToSource` for the per-profile agent dirs. Hosts get the
  exact contract the `roam` CLI dispatches instead of reimplementing it.
  The per-directory profile memory acts the same as the CLI launch: a host
  resolves the profile for a new session with
  `resolveProfileForDirectory(cwd)` (directory memory > stored default >
  plain pi, i.e. `resolveLaunch` without `--as`), and `createPlusAgentSession`
  / `createPlusAgentSessionRuntime` record `cwd -> profile` automatically
  when their `agentDir` is a materialized profile dir
  (`getDirectoryProfile/recordDirectoryProfile/profileNameForAgentDir` are
  exported for hosts managing the memory themselves).
- The roam context settings ship as a library: `readRoamSettings/updateRoamSettings`
  and the `get/setAutoCompactThresholdPercent`, `get/setContextFloorTokens`,
  `get/setContextWindowCapTokens` helpers (plus formatters/parsers) manage the
  `roam` block of the base agent `settings.json` that drives auto-compaction
  trigger math — the same store the roam TUI `/settings` rows edit. Hosts store
  their own keys in the same block via the generic pair.
  Session history management completes the surface: `SessionManager.listAll` to
  enumerate, `SessionManager.search(query)` to match titles and transcript text, and
  `SessionManager.deleteSession(path)` to remove a transcript.
- Pi package maintenance ships as a library (`src/packages.ts`): `listPackages`,
  `installPackage`, `removePackage`, and `updatePackages` are the programmatic form
  of `pi install`/`remove`/`list`/`update --extensions` — the pi packages (extensions,
  skills, prompts, themes) surface from pi.dev/docs/latest/packages. They take
  explicit `cwd`/`agentDir` (or a caller-owned `SettingsManager`) plus `projectTrusted`
  and an `onProgress` callback; project-scope (`local`) writes are refused by the
  underlying manager when the project is not trusted.
- MCP server management ships as a library (`src/mcp.ts`): `listMcpServers`,
  `addMcpServer`, `removeMcpServer`, and `updateMcpServer` are the programmatic form of
  `pi mcp`'s config CRUD (the global `<agentDir>/mcp.json`, or the trusted project's
  `<cwd>/.pi/mcp.json` via `local`/`scope`); `validateMcpServer` checks an entry without
  writing it; `checkMcpServers` reports each server's connection state, tools, and errors
  like `pi mcp list`; and `loginMcpServer`/`logoutMcpServer`/`listMcpCredentials` run pi's
  OAuth sign-in (browser `openUrl` callback, loopback redirect) and credential management.
  roam disables the TUI `/mcp` commands, so this is the MCP management entry for hosts.
- Model listing ships as a library (`src/models.ts`): `listAvailableModels({ profile }
  | { agentDir })` is the data behind `roam --list-models` /
  `roam --as <profile> --list-models` — it resolves a stored profile exactly like a
  profile launch (materializing its dir, so the profile's token, `models.json` and
  `model-input.json` overrides apply) and returns the credential-filtered models
  pi would offer there. `searchModels(models, search?)` applies the CLI's fuzzy
  matching and provider/rank/id ordering, and `formatModelList(models, search?)`
  renders the CLI's table (or its "no models available" guidance) as text, so a
  host can drive a native picker or reproduce the terminal output.
- Provider login ships as a library (`src/auth.ts`): `loginProvider(providerId, { agentDir?, interaction?, signal?, method? })`
  runs pi's model-runtime login flow (OAuth login page / API-key setup — the same
  flow `roam profile add <name> -p <provider>` and the `--sign-in` flag on
  `roam profile add`/`profile update` trigger) and persists the credential
  to `<agentDir>/auth.json`; `createTerminalAuthInteraction()` provides the readline
  terminal UI for CLI use, and hosts pass their own `AuthInteraction` to drive the
  prompts from a custom UI. To mirror the CLI's sign-in token overwrite, write the
  returned credential's `key` into `Profile.token` via `updateProfile` (and clear
  the field for OAuth logins, whose credential only lives in the profile's
  `auth.json` — a stored token would overwrite it at the next launch). roam disables the TUI `/login` (the `interactive-mode`
  and `slash-commands` core redirects are baked in here too), so this is the login
  entry for the whole product.
- `createPlusAgentSession()` extends the upstream `createAgentSession` (re-exported,
  with the whole upstream SDK surface) and always binds extensions once — do not call
  `session.bindExtensions()` yourself. Pass `ui` dialog handlers to get working
  `ask_user` questions (bound with mode `"rpc"`, so the tool falls back to sequential
  select/input/confirm dialogs bridged to your UI); omit `ui` for a headless session.
- `createPlusAgentSessionRuntime()` returns a `PlusAgentSessionRuntime` (an
  `AgentSessionRuntime` plus host-owned Bash execution) instead of a single
  session: the same roam layer and one-bind-per-session rules, plus the
  CLI's session-replacement machinery — `runtime.cd`-style switches
  (`switchSession`), `newSession`, and `fork` (with `{position: "at"}` for the CLI's
  in-place `/clone`). The roam `/cd`/`/init` extensions and anything else needing
  `commandContextActions` work out of the box: the factory wires runtime-routed
  actions by default (override via the `commandContextActions` option). The live
  session is `runtime.session` and **changes on every replacement** — re-subscribe in
  the `onRebind` callback (it also fires for the initial bind) and never call
  `bindExtensions()` yourself. `runtime.dispose()` is async and emits
  `session_shutdown`.

- `session.setAutoCompactionEnabled(bool)` writes the **global**
  `<agentDir>/settings.json` compaction flag (not a per-session setting), so a host
  toggle labeled per-session would surprise users — it also flips behavior for the
  `roam` CLI sharing that agent dir.
- Session recap failures are observable: the recap extension (auto-titles the
  session after the first prompt and every compaction) publishes every failed title
  call to `subscribeToRecapFailures(listener)` — `{ sessionId, reason: "timeout" |
  "error", message }` — so a host can surface "session name not set" in its own UI
  or trigger a retry. In-process only (one process hosts the session). Hosts that
  wire `ui.notify` also receive the failure as a transcript warning through the
  notify bridge.
- The staged `package.json` has an `exports` map, so deep imports are not reachable;
  `api.d.ts` re-exports the `@earendil-works/pi-coding-agent` types (exact-pinned
  dependency, type resolution only — the runtime is self-contained).
- `main` is re-exported from the upstream barrel but redirects to a stub that throws:
  the CLI entry is not part of the SDK. Likewise `parseArgs`/`Args` and
  `SettingsSelectorComponent` are upstream pi's versions, not the roam-branded CLI
  wrappers.

### Bash execution

Hosts can run shell commands outside an LLM turn through the runtime:

```ts
const result = await runtime.executeBash("git status", (chunk) => {
	process.stdout.write(chunk);
}, { id: "status-1" });

runtime.abortBash(); // cancels every command currently running on the session
```

The result is recorded in the session context unless `excludeFromContext` is
set. This API is for host-initiated actions (for example, a user-entered `!`
command); it does not route through the model's tool-permission gate, so the
host must obtain any required user consent before calling it. `excludeTools:
["bash"]` only controls the model-facing Bash tool during LLM turns.

### Sharing sessions

`/export` and `roam import` ship as a library (`src/session-share.ts`). Export
takes a running session, import takes only a file, so it can run before any
session exists — no provider is contacted and no model is called either way:

```ts
const file = writeSessionArchive(runtime.session.sessionManager); // <id>.roam in the session's cwd

// No session needed here: this reads the archive and writes the store.
const imported = importSessionArchive("/tmp/shared.roam");

// Start on the imported session.
const restored = await createPlusAgentSessionRuntime({
	cwd: imported.cwd,
	sessionManager: SessionManager.open(imported.path),
});
```

`writeSessionArchive(manager, path?)` takes the session's `SessionManager`; the
CLI calls the same code through `AgentSession.exportToRoam`, which the SDK's
upstream `AgentSession` type does not declare. The `.roam` file is a ZIP archive
of two entries: `session.md`, a readable summary (header table, recap, transcript
with tool output) and `session.jsonl`, the session record itself. Import reads
only the record, so the restored session keeps its id, entries and parent chain.
`renderSessionSummary` / `writeSessionSummary` produce the readable half alone,
and `serializeSessionShare` the record; `serializeSessionArchive` /
`parseSessionArchive` move a whole archive as bytes, for hosts whose transport is
a clipboard or an HTTP body rather than a file. Importing an id the store already
holds deletes the stored copy first (`imported.replaced` reports it). The store
directory defaults to the session's own cwd partition; pass `sessionDir` for a
host with its own session location.

Importing rewrites the stored file for that id, so it is a step for before a
session runs — the CLI does it as `roam import <path.roam>`, and the TUI has no
`/import`. A host that does have a session running passes its id as
`openSessionId`: overwriting that session's own file then throws instead of
replacing it underneath the host. `SessionShareError` carries parse failures with
the offending line number.

## Building the artifact

```bash
npm run build:offline          # at the repo root, first
npm run build                  # in packages/plus-api
npm publish --access public --ignore-scripts   # in packages/plus-api/dist/npm
```

## Tests

```bash
npx vitest run   # from packages/plus-api
```
