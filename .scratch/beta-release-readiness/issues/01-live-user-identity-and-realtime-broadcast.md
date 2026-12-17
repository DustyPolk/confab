# 01: Live User identity projection and `user.updated` realtime broadcast

**What to build:** Make Display name and Avatar changes propagate live across every open tab and every active Member in the Workspace, and resolve every User's Display name and Avatar through one deep shell-level User identity module so all visible names, Avatars, placeholders, `@mention` autocomplete suggestions, and accessible button labels stay in sync without reloading.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Updating a User's Display name, uploading an Avatar, or removing an Avatar broadcasts one email-free `user.updated` realtime event carrying only User ID, Handle, Display name, and Avatar (validated strictly with exact keys and `isAvatar`) to all active Workspace WebSocket connections.
- [x] Deactivated Users and revoked sessions never receive `user.updated` events, and no email address, Membership role, Membership status, or private Conversation metadata ever appears in the event payload (respecting ADR-0003).
- [x] One shell-level User identity module subscribes to realtime profile events and current session updates through a narrow Web realtime seam (backed by the real WebSocket adapter in production and an in-memory adapter in Vitest) and exposes a single resolution interface for any User reference.
- [x] All ad-hoc inline session overrides and redundant current-User props are removed from Message rows, Mentions feed, Admin Members, Channel Members, Channel header Avatar stacks, Direct Message views, Thread panels, Quick Switcher, Sidebar DM entries, and `@mention` autocomplete.
- [x] The four previously drifted surfaces—Thread summary last-Reply Display name, Mentions feed author Display name, Admin Members action button labels, and Channel member removal labels—plus Thread Reply placeholders and `@mention` autocomplete update immediately on both self-edits and teammate edits.
- [x] WebSocket reconnect reconciles cleanly with refreshed authoritative data so profile changes missed while offline are never overwritten by stale local overlay state.
- [x] Covered by fast Vitest tests using an in-memory realtime adapter, Worker integration tests for multi-Member and deactivated-User `user.updated` fanout, and Playwright multi-context end-to-end tests verifying live Display name and Avatar updates across open tabs and teammates without reload.

## Comments

- Merged `ticket/beta-01` (`a3b9ee0`) into `integration/beta-release-readiness` via `--no-ff` merge commit `8ef1df3`.
- Code review fix commit `d5d604e` hardened `handleReconnect()` to preserve/re-seed `currentSessionUser` while clearing stale teammate cache and added a unit regression test.
