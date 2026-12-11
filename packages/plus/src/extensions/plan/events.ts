/**
 * Notification published when the user approves a plan through ExitPlanMode.
 * The tasks extension listens so the approved plan's task list is created even
 * when the model forgets to do it in the approval response.
 */
export const PLAN_APPROVED_CHANNEL = "plan:approved";
