/**
 * Authenticated Admin SPA routes. Shared by the Worker tests and the web router
 * so route paths stay in one place; each route is gated by the matching
 * capability (`manageMembers` / `manageWorkspace`) in the shell and API.
 */

/** Admin Member management screen: roles, status, and password-reset links. */
export const ADMIN_MEMBERS_PATH = "/admin/members";

/** Admin Workspace settings screen: rename the Workspace. */
export const ADMIN_WORKSPACE_PATH = "/admin/workspace";
