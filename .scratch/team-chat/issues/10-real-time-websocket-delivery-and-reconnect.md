# 10: Real-time WebSocket delivery and reconnect

**What to build:** Connected clients receive live Message and Conversation updates for Channels and DMs without polling, recover from dropped connections by re-fetching state, stay consistent across multiple tabs, and lose connectivity when their session is revoked or Membership deactivated.

**Blocked by:** 08 — Channel messaging; 09 — 1:1 DMs

**Status:** ready-for-agent

- [ ] An authenticated client can open a WebSocket connection with its session cookie; missing or invalid sessions and disallowed Origins are rejected; only data for Conversations the User can access is sent.
- [ ] When a root Message is sent in a Channel or DM, connected Members with access receive a `message.created` event; sending clients reconcile it with optimistic state using the Message ID and idempotency key without duplication.
- [ ] Creating a DM on first Message and adding or removing Channel members deliver Conversation updates to affected Members so sidebars appear, update, or drop the Conversation; unauthorized Members do not receive the event.
- [ ] The client reconnects with backoff after a drop, re-fetches auth state, Conversation summaries, active Conversation history, and later Threads/Mentions as they exist, and ignores stale or duplicate events; multiple tabs share session state and stay consistent.
- [ ] Logout, password reset or change revocation, and Membership deactivation close existing sockets for the revoked sessions and prevent reconnection; affected UI returns to sign-in.
- [ ] WebSocket events are server-push only; mutations remain HTTP; no event replay log exists; reconnect behavior is tested with forced disconnects.
- [ ] Integration tests cover WebSocket authentication and Origin checks, Message events for Channels and DMs, Conversation updates, fanout authorization, reconnect re-fetch, multi-tab behavior, and revocation close; browser coverage verifies live Message delivery between two contexts.
