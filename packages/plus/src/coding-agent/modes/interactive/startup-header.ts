/**
 * The header the CLI layer mounts before any extension can call `setHeader`.
 *
 * Problem: upstream interactive mode builds pi's own startup header (the pi logo,
 * `pi v<version>`, "Pi can explain its own features and look up its docs") and
 * paints it before it blocks on the first-run work that roam needs: `run()`
 * mounts the header and renders it, then awaits `ensureTool("fd")` and
 * `ensureTool("rg")` and `rebindCurrentSession()`, which is what finally emits
 * `session_start` and lets the roam banner extension call `setHeader`. Right
 * after an install or upgrade the managed bin dir is empty, so those awaits
 * download rg/fd from GitHub — repainting the screen with their status text all
 * the while — and hold it for seconds:
 *
 *   ui.start() -> mount pi header -> render   <- pi painted
 *   -> await fd/rg download (seconds, status repaints) -> session_start -> roam banner
 *
 * So a roam user sees pi branding on the first launch after each install.
 *
 * Solution: the CLI layer registers its banner factory here and the
 * interactive-mode wrapper mounts it in place of pi's header before the first
 * frame is drawn. pi's header is never mounted, so it is never painted; when the
 * real banner extension runs at `session_start`, `setExtensionHeader` disposes
 * this one and swaps in the live banner.
 *
 * This holder is process-global on purpose, unlike the per-runtime state
 * plus extensions keep: the TUI is one runtime per process (`main.ts` builds a
 * single `InteractiveMode`, and the terminal it takes over cannot be shared),
 * and hosts that do run several runtimes in a process (SDK, desktop) never
 * register a factory, so they keep pi's header untouched.
 */
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { Theme } from "../../../../../coding-agent/src/modes/interactive/theme/theme.ts";

/** Header component built before extensions load, same shape `setHeader` takes. */
export type StartupHeader = Component & { dispose?(): void };

export type StartupHeaderFactory = (tui: TUI, theme: Theme) => StartupHeader;

let startupHeaderFactory: StartupHeaderFactory | undefined;

/**
 * Register the pre-extension header (last write wins; undefined restores pi's
 * own header). Called from the CLI layer's entry, before interactive mode runs.
 */
export function setStartupHeader(factory: StartupHeaderFactory | undefined): void {
	startupHeaderFactory = factory;
}

/** The registered pre-extension header, or undefined when the host has none. */
export function getStartupHeader(): StartupHeaderFactory | undefined {
	return startupHeaderFactory;
}
