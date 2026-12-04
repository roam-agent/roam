/**
 * Tests for the plus interactive-mode wrapper's startup-header patch: roam's
 * banner takes pi's startup header slot before the first frame is drawn, so pi
 * branding never paints while the first-run rg/fd download and the extension
 * init run between the mount and the banner extension's session_start.
 */

import assert from "node:assert/strict";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, it } from "vitest";
import type { Theme } from "../../../coding-agent/src/modes/interactive/theme/theme.ts";
// The wrapper module, for its prototype patches (it re-exports InteractiveMode).
import { InteractiveMode } from "../../src/coding-agent/modes/interactive/interactive-mode.ts";
import {
	type StartupHeader,
	type StartupHeaderFactory,
	setStartupHeader,
} from "../../src/coding-agent/modes/interactive/startup-header.ts";

interface StartupHeaderMethods {
	shouldShowStartupHeader(): boolean;
	setExtensionHeader(factory: StartupHeaderFactory | undefined): void;
}

const prototype = InteractiveMode.prototype as unknown as StartupHeaderMethods;

const banner: StartupHeaderFactory = (_tui: TUI, _theme: Theme): StartupHeader => ({
	render: () => ["roam agent v0.0.0"],
	invalidate: () => {},
});

/** Minimal stand-in for the mode: the two private members the patch uses. */
function createHost(quietStartup: boolean) {
	const mounted: (StartupHeaderFactory | undefined)[] = [];
	const host = {
		mounted,
		options: { verbose: false },
		settingsManager: { getQuietStartup: () => quietStartup },
		setExtensionHeader(factory: StartupHeaderFactory | undefined) {
			mounted.push(factory);
		},
	};
	return host as unknown as StartupHeaderMethods & { mounted: typeof mounted };
}

/** Let the pending next ticks run (upstream renders from one of its own). */
function settled(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => setStartupHeader(undefined));

describe("startup header (roam replaces pi's)", () => {
	it("silences pi's header and mounts the registered banner before any render", async () => {
		setStartupHeader(banner);
		const host = createHost(false);

		const showsPiHeader = prototype.shouldShowStartupHeader.call(host);
		assert.equal(showsPiHeader, false, "upstream must take its silenced branch");
		assert.deepEqual(host.mounted, [], "mounting waits for the header slot to exist");

		await settled();
		assert.deepEqual(host.mounted, [banner]);
	});

	it("leaves pi's header alone when the host registered none", async () => {
		const host = createHost(false);

		assert.equal(prototype.shouldShowStartupHeader.call(host), true);

		await settled();
		assert.deepEqual(host.mounted, []);
	});

	it("keeps quietStartup quiet", async () => {
		setStartupHeader(banner);
		const host = createHost(true);

		assert.equal(prototype.shouldShowStartupHeader.call(host), false);

		await settled();
		assert.deepEqual(host.mounted, []);
	});
});
