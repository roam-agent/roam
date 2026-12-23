/**
 * package-manager.ts — local-path package source matching tolerant of the
 * caller's cwd.
 *
 * Settings persist local package sources relative to the scope's settings base
 * (the agent dir for user scope, <cwd>/.pi for project scope), and
 * listConfiguredPackages() hands those strings to hosts verbatim. Upstream's
 * packageSourcesMatch resolves the input side against the manager's cwd only —
 * correct for a CLI user typing a path from their shell, wrong for a host
 * (pi-plus-sdk embeds such as pi-plus-desktop) whose process cwd differs from
 * the settings base: passing the listed source string back to remove() then
 * fails with "No matching package found", so such packages cannot be removed.
 * (update() is unaffected: it matches through getPackageIdentity(), which is
 * anchored at the scope's settings base on both sides.)
 *
 * The patch widens the private packageSourcesMatch: an input exactly equal to
 * the configured source string always matches, and an input that only matches
 * when interpreted as a settings-stored source (anchored at the scope's
 * settings base rather than the cwd) also matches. Both keys go through
 * upstream's getSourceMatchKeyForSettings, so the comparison inherits
 * upstream's path canonicalization instead of reimplementing it.
 *
 * The patch applies to the shared upstream class object, so every module sees
 * the same behavior regardless of import order. Wired in for the roam CLI and
 * the pi-plus-sdk bundle via the redirect table in packages/plus/loader/redirects.mjs.
 *
 * Hub profiles run on the shared agent dir. A caller that keeps passing the
 * profile dir as its `agentDir` (SDK embedders open one tab per profile) must
 * still resolve and install packages in the machine-wide `~/.pi/agent/npm|git`
 * trees, never in a per-profile copy: the exported DefaultPackageManager class
 * normalizes its constructor's `agentDir` through getProfileFilesLocation()
 * before handing it to upstream, so the install roots, temporary dirs and
 * auto-discovered resource base are always the shared base dir while the
 * layered settings manager keeps the profile's packages snapshot/overrides.
 */
export * from "../../../../coding-agent/src/core/package-manager.ts";

import { DefaultPackageManager as UpstreamDefaultPackageManager } from "../../../../coding-agent/src/core/package-manager.ts";
import type { PackageSource } from "../../../../coding-agent/src/core/settings-manager.ts";
import { getProfileFilesLocation } from "./profile-settings.ts";

type PackageManagerOptions = ConstructorParameters<typeof UpstreamDefaultPackageManager>[0];

/** Mirror of upstream's non-exported SourceScope. */
type SourceScope = "user" | "project" | "temporary";

/** The private upstream surface the patch below calls into. */
interface PackageManagerInternals {
	getPackageSourceString(source: PackageSource): string;
	getSourceMatchKeyForSettings(source: string, scope: SourceScope): string;
	packageSourcesMatch(existing: PackageSource, inputSource: string, scope: SourceScope): boolean;
}

const prototype = UpstreamDefaultPackageManager.prototype as unknown as PackageManagerInternals;

const originalPackageSourcesMatch = prototype.packageSourcesMatch;
prototype.packageSourcesMatch = function (
	this: PackageManagerInternals,
	existing: PackageSource,
	inputSource: string,
	scope: SourceScope,
): boolean {
	const existingSource = this.getPackageSourceString(existing);
	// A caller may echo back the configured source verbatim (e.g. a settings UI
	// listing packages) — that always refers to the same package.
	if (existingSource === inputSource) {
		return true;
	}
	if (originalPackageSourcesMatch.call(this, existing, inputSource, scope)) {
		return true;
	}
	// Local sources are persisted relative to the scope's settings base, which
	// need not be this manager's cwd; also match the input when it is resolved
	// against that base like a settings-stored source.
	return (
		this.getSourceMatchKeyForSettings(existingSource, scope) === this.getSourceMatchKeyForSettings(inputSource, scope)
	);
};

/**
 * Upstream DefaultPackageManager with the hub-profile split: a profile dir is a
 * settings overlay, not an agent dir, so package installs/resolution always run
 * against the shared base agent dir (`getProfileFilesLocation().baseDir`).
 * Plain (non-profile) agent dirs pass through untouched.
 */
export class DefaultPackageManager extends UpstreamDefaultPackageManager {
	constructor(options: PackageManagerOptions) {
		const location = getProfileFilesLocation(options.agentDir);
		super(location ? { ...options, agentDir: location.baseDir } : options);
	}
}
