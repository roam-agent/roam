/** Hidden built-in extensions shared by the roam CLI wrapper and the roam-sdk entry. */

export { registerAskUser } from "./ask-user/index.ts";
export { registerCd } from "./cd/index.ts";
export { registerContextGuard } from "./context-guard/index.ts";
export { registerDiagram } from "./diagram/index.ts";
export { registerDiff } from "./diff/index.ts";
export { registerUserHooks } from "./hooks/index.ts";
export { registerInit } from "./init/index.ts";
export { registerMcpAutocomplete } from "./mcp-autocomplete/index.ts";
export { registerMemory } from "./memory/index.ts";
export {
	createPermissionsExtension,
	gatePermissionToolCall,
	PERMISSION_MODE_LABELS,
	PERMISSION_MODES,
	type PermissionMode,
	type PermissionModeState,
	type PermissionsExtensionOptions,
	parsePermissionMode,
} from "./permissions/index.ts";
export {
	type PlanReviewDialogChoice,
	type PlanReviewDialogUI,
	registerPlan,
} from "./plan/index.ts";
export { registerRecap } from "./recap/index.ts";
export { registerRewind } from "./rewind/index.ts";
export { registerSubagent } from "./subagent/index.ts";
export { registerTasks } from "./tasks/index.ts";
export { registerTextComment } from "./text-comment/index.ts";
export { registerWebSearch } from "./web-search/index.ts";
