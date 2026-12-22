# 03: Sessions end after 90 days, and a Member can see and end them

**What to build:** Everyone signs in again after at most 90 days, even if active. The profile lists where the Member is signed in, with a sign-out button for each.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A session ends 90 days after sign-in however often it is used. The existing 30 days without use still applies.
- [x] The limit holds for HTTP requests, an open WebSocket, push notifications, and the cookie's own expiry.
- [x] "Where you're signed in" shows each session's browser and system, when it began, when it was last used, and which one is this device.
- [x] Signing one out ends it at once, closes its connections, and stops its push notifications. A Member can never see or end another Member's sessions.
- [x] What is stored about a device is only what the list shows. No IP address is stored.
- [x] It works on a phone.
- [x] The upgrade notes say that sessions older than 90 days end.
- [x] Rule S7 in `docs/security-model.md` has its test and no gap.
- [x] Closes `.scratch/security-hardening/issues/13`.
