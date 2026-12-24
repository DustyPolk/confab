# Capacity of one deployment

This page reports how many connected Members one Confab deployment served on one machine, what stopped it, and how to rerun the measurement. Every number comes from `pnpm bench:load` against the built app running inside the pinned `workerd` binary. Nothing here is extrapolated.

## Result

On the test machine, one deployment kept message delivery at p95 under 250 ms with **2,000 connected Members** in 3 of 3 runs (150 to 168 ms) at the activity level described in [the workload](#workload). At 2,250 Members it held in 2 of 3 runs, so the knee lies at about 2,250. Before audience-scoped fanout, the same machine held 1,750 Members, and its knee lay between 1,750 and 2,000. The server now keeps up with the offered load through 3,500 Members and saturates at 4,000. Before, it saturated at 2,500. The [after table](#after-audience-scoped-fanout) gives the run counts and ranges, and the [before result](#before-audience-scoped-fanout) is kept below it.

The change that moved the knee is [audience-scoped fanout](#audience-scoped-fanout). A realtime event now checks the session and Membership of the sockets in its audience only. Before, it checked every connected socket, even when the event went to one Member.

Up to 4,000 Members after the change, no request failed and no realtime frame was lost, even in the overloaded steps. Overload showed up as latency, not as errors.

The limiter is still the Workspace Durable Object's single JavaScript thread. It now spends its time on events whose audience is every Member: messages, replies, and reactions in #general, and presence. Each one checks and sends to every connected socket, and the number of those events grows with the number of Members, so that part of the work still grows with the square of the Member count. The [limiter section](#what-saturates) gives the evidence.

Memory is the second constraint. `workerd` holds 437 to 508 KiB of resident memory per open WebSocket with permessage-deflate negotiated, which every browser offers. At 1,750 Members the process used about 955 MiB. `compose.yaml` limits `workerd` to 2 GiB, which leaves room for the 1,134 MiB used at 2,000 Members; `CONFAB_WORKERD_MEMORY` changes it.

A restart makes all clients reconnect at once. Since [Presence changes are announced together](#reconnect-storm), 2,000 sockets reconnect in about 2 seconds. Before, they took about 35 seconds. The "Connect all" columns below are from before that change.

These numbers are for one machine with no network between client and server. Treat them as an upper bound for a similar CPU, and expect lower numbers on a slower core.

## Test machine

- CPU: 12th Gen Intel Core i7-12700KF, 20 logical cores (8 performance cores with 2 threads each, 4 efficiency cores). The Durable Object uses one thread, so single-core speed decides the result.
- RAM: 31 GiB.
- Kernel: Linux 7.3.8.
- Node.js 27.0.0-alpha, `workerd` 1.20261214.1. App commit `9323076` for the before result. The after result used this branch's head, with base runs of `9323076` plus the load test in the same session.
- One-minute load average during the measured holds was 0.6 to 4.0 on 20 logical cores, including the load generator. Desktop applications and another process's test runs were running at the same time.

## Workload

Each simulated Member has the app open and holds one WebSocket. The activity per connected Member per minute is:

| Action | Rate per Member per minute | Request |
| --- | --- | --- |
| Send a message | 0.2 (one every 5 minutes) | `POST /api/conversations/:id/messages`, or a thread reply |
| Add a reaction | 0.2 | `POST /api/messages/:id/reactions` |
| Mark a conversation read | 1 | `POST /api/conversations/:id/read` |
| Load a history page | 0.5 | `GET /api/conversations/:id/messages?limit=50`, 30% with `before` |
| Open a thread | 0.1 | `GET /api/conversations/:id/threads/:rootId` |
| Refresh the sidebar | 0.2 | `GET /api/conversations` |
| Close and reopen the app | 0.02 | close the socket, wait 1 to 5 s, then `GET /api/auth/me`, `GET /api/members`, `GET /api/conversations`, reconnect, and load one history page |

Of the sends, 15% go to a DM and 20% are thread replies. The rest are channel messages. 10% of those go to #general, which every Member belongs to, and 90% go to one of the Member's other channels. Members read far more than they write. Each Member makes about 2.2 requests a minute, and 0.2 of them create a message. The product has no typing indicator, so the test sends none.

Arrivals are random (Poisson) and open loop. An action fires at its scheduled time whether or not earlier requests have answered, so a slow server shows up as latency instead of a lower offered load.

Each step is a fresh deployment seeded with:

- N Members, all in #general.
- N/10 more channels of 5 to 50 Members, most of them small. 10% are private.
- 1.5 × N DMs.
- 100,000 messages over 90 days. 10% are in #general, 15% are in DMs, and 75% are in channels, in proportion to size. 10% are thread replies, 1.5% are deleted, 2% mention someone, and 5% have a reaction.
- Unread backlogs. In each conversation, half of the Members are caught up, and the rest are behind by up to the whole history.

## Audience-scoped fanout

Each publish function in `src/worker/realtime/hub.ts` names its audience, and `deliverToAudience` checks only the sockets in it. An `Audience` is one of three shapes:

- `workspace`: every connected socket.
- `users`: the sockets of the named Users, found through each socket's `user:<id>` tag.
- `conversation`: the sockets of every User in the Conversation's member rows. For a channel, that is every `channel_members` row. For a DM, it is both participants. Users whose Membership is no longer active stay in the list, so a deactivated Member's open socket is still found and closed.

The hub finds the sockets of a `users` or `conversation` audience one `user:<id>` tag at a time. When the audience has more than 64 Users and more Users than a quarter of the connected sockets, it lists every socket once and keeps the audience's sockets instead, which costs less at that size. Both ways find the same sockets.

Within the audience, every socket goes through the same check as before, in the same transaction as the send: the session must be unrevoked and unexpired, and the Member must be active. Each event builder then applies its own access rule, such as Conversation access for message events, exactly as it did when every socket was checked. A socket that fails the check is closed with `session.revoked`, as before, and if that was the User's last socket, every Member gets a `presence.updated` offline frame.

| Publish function | Recipients before | Candidates checked before | Candidates checked after | Recipients after |
| --- | --- | --- | --- | --- |
| `publishMessageCreated`: `message.created` and each reader's `read-state.updated` | Usable sockets whose Member can read the Conversation | every socket | Conversation members | same |
| `publishMessageEdited` | same rule | every socket | Conversation members | same |
| `publishMessageDeleted` | same rule | every socket | Conversation members | same |
| `publishReplyCreated`: the reply, the root's update, and read states | same rule | every socket | Conversation members | same |
| `publishMessageRefreshed` | same rule | every socket | Conversation members | same |
| `publishPinUpdated` | same rule | every socket | Conversation members | same |
| `publishConversationUpdated` with no affected Users | same rule | every socket | Conversation members | same |
| `publishConversationUpdated` with affected Users | The affected Users' usable sockets. Members with access get the Conversation, the others a removal notice without content. | every socket | affected Users | same |
| `publishReadStateUpdated` | The reader's own usable sockets | every socket | the reader | same |
| `publishNotificationPreferenceUpdated` | The User's own usable sockets | every socket | that User | same |
| `publishLaterUpdated` (added later, so it has no "before") | not applicable | not applicable | that User | The User's own usable sockets |
| `publishScheduledMessagesUpdated` (added later) | not applicable | not applicable | that User | The User's own usable sockets |
| `publishFavoriteUpdated` (added later) | not applicable | not applicable | that User | The User's own usable sockets |
| `publishUserUpdated` | Every usable socket | every socket | every socket | same |
| `presence.updated` on connect and on last disconnect | Every usable socket | every socket | every socket | same (unchanged code) |
| `session.revoked` on sign-out or deactivation (`closeSocketsForSession`, `closeSocketsForUser`) | That session's or User's sockets | tag lookup | tag lookup | same (unchanged code) |

A stale socket now gets closed at the first of these moments: an event whose audience includes it, a Workspace-wide event, a socket connecting, a socket closing (a client disconnect or a server close), or the Workspace's maintenance alarm, which closes every socket that fails the check. Before, any event closed it. The alarm bounds the wait. A socket whose session expired is closed at most about `ATTACHMENT_CLEANUP_SWEEP_SECONDS` (default 60 s) after the expiry. A stale socket can't receive a frame in either design, because the check runs before every send, so it gets no frame while it waits. Only the moment it is closed changed.

`publishChannelContentEvent` (`project.updated`, `task.updated`, `whiteboard.updated`, and `note.updated`) came after these measurements. It reaches Conversation members only, like `publishPinUpdated`, and is not part of the load test's workload. While someone draws, a whiteboard publishes at most about two and a half events a second to every member of its Channel; the event names the Whiteboard and its new version, and only Members who have it open fetch the changed shapes. A Note does the same while someone types.

`publishChannelMembersUpdated` (`channel-members.updated`) is newer still. It also reaches Conversation members only, once for each time someone joins, leaves, is added to, or is removed from a Channel. An accepted Invite publishes it once, for `#general`; deactivating or reactivating a Member publishes it once for each Channel they were or are in. Each tab that has the Channel open then fetches its member list once; changes close together share one fetch.

`test/unit/security-fanout-audience.test.ts` pins the exact recipients of every row above, with revoked, expired, deactivated, and demoted Members connected. `test/unit/security-fanout-audit.test.ts` drives 900 random steps over 300 Users and checks after every publish that each usable socket in the audience got exactly one frame and every other socket got none.

### Cost per publish

The `send-fanout` micro-benchmark (`pnpm bench:fanout --users 2000`) runs each publish against an in-memory SQLite with 2,000 connected Users on 2,200 fake sockets. Cells show the median of the per-run medians and, in parentheses, the range. The before build (`4af1cb8`) ran 5 times, and the after build ran 10 times, interleaved with it. The one-minute load average was 1.6 to 2.5 on 20 logical cores, and every run produced the same frames.

| Publish | Before ms | After ms |
| --- | --- | --- |
| `read-state.updated` for one reader | 4.53 (4.33 to 4.63) | 0.010 (0.009 to 0.011) |
| DM message | 4.57 (4.47 to 4.88) | 0.092 (0.087 to 0.098) |
| Message in a 63-member channel | 4.93 (4.74 to 5.02) | 0.51 (0.49 to 0.53) |
| #general message, including the read-state update | 12.33 (12.09 to 12.70) | 12.99 (12.71 to 14.46) |
| #general reply | 6.92 (6.63 to 7.25) | 7.07 (6.88 to 8.33) |
| #general edit | 6.79 (6.49 to 7.27) | 7.13 (6.89 to 7.85) |
| #general reaction | 6.71 (6.47 to 7.25) | 7.26 (6.99 to 8.15) |
| #general delete | 10.39 (9.88 to 11.05) | 10.47 (10.13 to 11.07) |

Events for a small audience no longer cost time per connected socket. Events whose audience is every Member cost 1 to 8% more than before. They run the same number of SQL statements as before. When those sockets were found one User tag at a time, before the hub listed every socket for a large audience, the same events were 6 to 15% slower than before in this session.

## Results

`Delivery` is the time from just before the sender issues the send request to the moment a recipient's socket receives the `message.created` frame. It is measured on every recipient socket for every message the test sent. `Send` covers channel, #general, DM, and reply requests. `Busiest thread` is the CPU of the busiest `workerd` thread, sampled every second. `Gen` is the load generator.

### After audience-scoped fanout

These runs used the built app at this branch's head, with the same workload, seed, and machine as the original measurement. Base runs of the unmodified build ran in the same session, round-robin with the head runs, so the two builds saw the same machine conditions. The one-minute load average during the holds was 1.5 to 3.3, except one base run at 1,500 Members, at 6.2. Cells show the median and, in parentheses, the range.

| Members | Build | Runs | Sends/s | Frames/s | Delivery p50 / p95 / p99 ms | Errors | Dropped | Busiest thread % mean (1 s max) | `workerd` RSS MiB | Connect all s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1,500 | before | 2 | 5.1 | 5,632 | 48 / 108 (77 to 139) / 148 | 0 | 0 | 41 (70) | 940 | 20.0 |
| 1,500 | after | 1 | 4.9 | 5,543 | 47 / 140 / 273 | 0 | 0 | 22 (55) | 1,055 | 19.8 |
| 1,750 | before | 2 | 5.9 | 9,374 | 55 / 133 (127 to 139) / 213 | 0 | 0 | 53 (89) | 1,034 | 25.8 |
| 1,750 | after | 1 | 6.0 | 9,756 | 55 / 139 / 195 | 0 | 0 | 31 (65) | 959 | 24.9 |
| 2,000 | before | 3 | 6.7 | 12,531 | 74 / 207 (189 to 327) / 296 | 0 | 0 | 67 (96) | 1,105 | 33.6 |
| **2,000** | after | 3 | 7.2 | 12,046 | 65 / **158 (150 to 168)** / 213 | 0 | 0 | 39 (77) | 1,134 | 34.1 |
| 2,250 | after | 3 | 7.7 | 15,065 | 79 / 224 (209 to 268) / 327 | 0 | 0 | 47 (93) | 1,357 | 43.8 |
| 2,500 | before | 3 | 7.8 | 15,536 | 4,990 / 6,793 (6,029 to 8,976) / 6,999 | 0 | 0 | 96 (98) | 1,466 | 54.6 |
| 2,500 | after | 4 | 8.5 | 17,236 | 101 / 293 (222 to 559) / 401 | 0 | 0 | 54 (94) | 1,418 | 53.1 |
| 2,750 | after | 3 | 9.3 | 22,210 | 178 / 559 (553 to 1,863) / 724 | 0 | 0 | 69 (96) | 1,613 | 65.9 |
| 3,000 | before | 1 | 5.0 | 16,033 | 18,744 / 30,220 / 30,828 | 359 | 0 | 96 (99) | 2,231 | 79.6 |
| 3,000 | after | 2 | 9.9 | 24,707 | 318 / 946 (689 to 1,203) / 1,247 | 0 | 0 | 74 (96) | 1,660 | 79.7 |
| 3,500 | after | 1 | 11.9 | 28,410 | 1,089 / 2,163 / 2,438 | 0 | 0 | 88 (96) | 1,855 | 114.0 |
| 4,000 | after | 1 | 9.6 | 29,765 | 13,498 / 21,546 / 22,646 | 0 | 0 | 94 (95) | 2,873 | 141.5 |

At 2,000 Members, p95 stayed under 250 ms in 3 of 3 runs after the change and 2 of 3 before. At 2,250 it held in 2 of 3 runs, and at 2,500 in 1 of 4, so the knee now lies between 2,000 and 2,500, at about 2,250. Before, it lay between 1,750 and 2,000.

The larger gain is in throughput. Before the change, the server saturated at 2,500 Members: the busiest thread ran at 96%, and delivery took seconds. At 3,000 it accepted 5.0 sends a second of the 10 offered, and 359 requests timed out. After the change, the server kept up with the offered load through 3,500 Members, at 88% thread CPU, and saturated at 4,000, where delivery took 13 to 22 seconds. No step dropped a frame, and no step after the change had an error.

Below the knee, delivery p95 did not improve, even though the thread's CPU fell by 40%. Delivery percentiles count every recipient, so they are dominated by #general messages, which reach every socket. The time to fan one #general message out to 2,000 sockets is the same as before. The [limiter section](#what-saturates) explains why.

Each step at 3,500 Members and above ran once. The head build's 1,500 and 1,750 steps also ran once. Runs at the same step varied by up to 3 times at p95, for example 553 to 1,863 ms at 2,750 Members, so treat a single run as a rough figure.

### Before audience-scoped fanout

This is the original measurement, at app commit `9323076`, before the change. Steps near the knee ran 3 times each, round-robin over the steps. Cells show the median and, in parentheses, the range. Other steps ran once.

| Members | Runs | Sends/s | Frames/s | Requests/s | Delivery p50 / p95 / p99 ms | Send p95 ms | Read-marker p95 ms | Errors | Busiest thread % mean (1 s max) | `workerd` RSS MiB | Gen CPU % max | Gen lag p99 ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 1 | 0.4 | 34 | 4 | 4 / 9 / 9 | 8 | 2 | 0 | 1 (2) | 143 | 0 | 1.0 |
| 250 | 1 | 0.9 | 255 | 10 | 8 / 11 / 12 | 16 | 3 | 0 | 2 (5) | 232 | 1 | 1.0 |
| 500 | 1 | 1.8 | 835 | 19 | 13 / 19 / 20 | 27 | 5 | 0 | 6 (11) | 354 | 2 | 1.0 |
| 1,000 | 1 | 3.5 | 2,906 | 37 | 27 / 58 / 117 | 63 | 33 | 0 | 19 (30) | 631 | 4 | 0.9 |
| 1,500 | 3 | 4.8 (4.4 to 5.3) | 6,109 | 56 | 43 / 136 (104 to 153) / 233 | 117 | 91 | 0 | 38 (66) | 886 | 8 | 1.0 |
| **1,750** | 3 | 5.8 (5.0 to 5.9) | 8,721 | 66 | 54 / **156 (127 to 185)** / 207 | 180 | 150 | 0 | 49 (95) | 955 | 7 | 1.0 |
| 2,000 | 3 | 6.8 (6.8 to 6.8) | 12,679 | 75 | 83 / 477 (257 to 1,057) / 588 | 486 | 432 | 0 | 69 (97) | 1,085 | 11 | 1.0 |
| 2,500 | 3 | 8.5 (7.6 to 8.6) | 15,727 | 96 | 2,747 / 4,655 (3,488 to 8,712) / 4,748 | 4,655 | 4,701 | 0 | 96 (99) | 1,394 | 11 | 1.0 |
| 3,000 | 1 | 6.0 | 16,040 | 76 | 18,193 / 28,754 / 29,625 | 29,041 | 28,754 | 0 | 96 (98) | 2,263 | 12 | 1.0 |
| 5,000 | 1 | 0 | 16,219 | 149 | 43,671 / 62,482 / 63,738 | 28,187 | 28,469 | 8,097 | 95 (100) | 4,620 | 8 | 1.0 |

The steps at 2,500 Members and above never reached a steady state. Their latency depends on how long the step lasts, because the queue grows for the whole step. Read them as "saturated", not as a latency.

At 3,000 Members the server accepted 6.0 sends a second while the Members offered 10. Throughput fell below the offered load. At 5,000 Members, 8,067 requests waited longer than the load generator's 30-second timeout, which a browser would not enforce, and 30 reconnects timed out during the WebSocket handshake. Those are the 8,097 errors. No send finished inside the timeout, so the step has no accepted sends and no delivery check.

Up to 3,000 Members, every request succeeded, no request got `429`, and every accepted message reached every Member who held a socket for the whole step.

## What saturates

### After audience-scoped fanout

The limiter is still the Durable Object's one JavaScript thread. A V8 CPU profile of the `workerd` isolate during a 2,000-Member step, the old knee, shows where its time goes now. The profiler slows the server, so the profile gives shares, not speeds. The 3,000-Member column comes from a profile at that step.

| Code path (inclusive) | Before, 2,000 Members | After, 2,000 Members | After, 3,000 Members |
| --- | --- | --- | --- |
| Realtime publish path (`deliverToSockets` before, `deliverToAudience` after) | 82% | 42% | 55% |
| Session and Membership check (`partitionAuthorizedSockets`) | 60% | 17% | 19% |
| `queryInBatches`, the batched `IN (...)` reads inside publishes | 53% | 29% | 29% |
| `sendDeliveries`, the `WebSocket.send` calls | 6% | 17% | 20% |
| `publishReadStateUpdated` | 53% | 0.9% | 0.7% |
| `publishMessageCreated` | 15%, with replies | 19% | 25% |
| `publishReplyCreated` | (in the row above) | 7% | 7% |
| `publishReactionUpdated` | 14% | 15% | 23% |

Read markers dropped from half of the thread's time to almost nothing. What is left is mostly messages, replies, and reactions in #general. Each of those checks every connected socket and sends to every connected socket, because #general's audience is every Member. With 10% of channel messages in #general, the number of such events grows with the Member count, and each costs time per socket, so this part still grows with the square of the Member count. At 3,000 Members, sending took as much of the thread as checking. Part of the send cost is permessage-deflate, which compresses each frame once per socket.

Messages in other channels and DMs, read markers, and notification preferences now cost time per Member in the audience, not per connected socket.

### Before audience-scoped fanout

The `workerd` process ran one busy thread, which accounts for nearly all of the process CPU at every step. That thread averaged 69% of one core at 2,000 Members, with one-second peaks of 96 to 98%, and 96% at 2,500. The machine's other cores had spare capacity. Bursts of work, such as a #general message to every socket or several reconnects in one second, push the thread to 100% for a moment, and every other request waits behind them. That is why p95 latency rises at a mean CPU of about 70%.

A V8 CPU profile of the `workerd` isolate during a 2,000-Member step shows where that thread's time goes. The profiler slows the server, so the profile gives shares, not speeds:

| Code path (inclusive) | Share of samples |
| --- | --- |
| `deliverToSockets`, the realtime publish path | 82% |
| `partitionAuthorizedSockets`, the per-event session and Membership check of every connected socket | 60% |
| `queryInBatches` inside that check, the `SELECT ... WHERE id IN (...)` batches over all sessions and Memberships | 53% |
| `listSockets`, reading the tags of every socket | 13% |
| `sendDeliveries`, the actual `WebSocket.send` calls | 6% |
| `publishReadStateUpdated`, the publish after `POST .../read` | 53% |
| `publishReactionUpdated` | 14% |
| `publishMessageCreated` and `publishReplyCreated` | 15% |

The most frequent write, a read-marker update, accounts for over half of the thread's time. It sends one `read-state.updated` frame to the reader's own sockets, but `publishReadStateUpdated` in `src/worker/realtime/hub.ts` called `deliverToSockets`, which ran `partitionAuthorizedSockets` over every connected socket first. With 2,000 Members connected, each read marker checks 2,000 sessions to deliver one frame.

An experiment confirms the attribution. A throwaway build changed only `publishReadStateUpdated`, so that it authorizes the reader's own sockets (`state.getWebSockets("user:<id>")`) instead of every socket. That build preceded audience-scoped fanout and is not part of it. With the same workload, 3 runs per step:

| Members | Build | Busiest thread % mean | Delivery p95 ms, median (range) |
| --- | --- | --- | --- |
| 2,000 | unmodified | 69 | 477 (257 to 1,057) |
| 2,000 | read-state experiment | 44 | 185 (180 to 252) |
| 2,500 | unmodified | 96 | 4,655 (3,488 to 8,712) |
| 2,500 | read-state experiment | 63 | 395 (245 to 440) |

The change cut the thread's CPU by about a third and moved the knee from between 1,750 and 2,000 Members to about 2,500. It does not remove the limiter. Messages, reactions, and presence still check every connected socket, and #general still sends to every socket, so the work still grows with the square of the Member count.

Permessage-deflate also costs the thread time. Each socket has its own compression state, so each frame is compressed once per recipient. Turning the extension off lowered the busiest thread's CPU by 10 points, so the compression runs on that thread. That is an inference from the CPU numbers, not from a profile. These are 3 runs at 1,750 Members with the load generator's deflate offer turned off:

| permessage-deflate | Busiest thread % mean | Delivery p95 ms, median (range) | Send p95 ms | `workerd` RSS MiB |
| --- | --- | --- | --- | --- |
| on, as browsers offer it | 49 | 156 (127 to 185) | 180 | 955 |
| off | 39 | 62 (52 to 71) | 83 | 467 |

Browsers always offer the extension, so the headline uses it. A server-side option to refuse it is outside this test.

The load generator was not the limiter:

- Its busiest process stayed at or below 13% of a core at every mixed step, and its event loop never fell behind by more than 1.2 ms at p99.
- WebSocket frames are decompressed in the generator, so a slow generator could inflate delivery latency without showing up as event-loop lag. To rule that out, the 1,750-Member step ran twice more with 8 generator processes instead of 2. Delivery p50 was 58 and 57 ms and p95 was 178 and 147 ms, the same as with 2 processes (p50 51 to 56 ms, p95 127 to 185 ms).
- Memory, file descriptors, and ports were far from their limits. At 3,000 Members, `workerd` used 2.3 GiB of 31 GiB RAM and 12,145 of 524,288 file descriptors.

## Burst test with one sender and everyone in #general

In this test every Member is connected and idle, and one Member posts to #general at a fixed rate for 15 seconds per rate. Each message sends two frames to every socket: `message.created` and `read-state.updated`. One run per rate.

| Connected Members | Offered msg/s | Accepted msg/s | Frames/s | Delivery p50 / p95 / p99 ms | Busiest thread % |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 10 | 9.9 | 19,857 | 24 / 33 / 35 | 34 |
| 1,000 | 20 | 20.0 | 39,974 | 24 / 33 / 38 | 68 |
| 1,000 | 50 | 31.2 | 62,413 | 5,512 / 10,115 / 10,631 | 93 |
| 2,000 | 5 | 5.0 | 19,994 | 45 / 64 / 68 | 33 |
| 2,000 | 10 | 9.9 | 39,724 | 45 / 63 / 69 | 65 |
| 2,000 | 20 | 15.9 | 63,783 | 4,090 / 7,579 / 7,966 | 92 |

With 1,000 Members, #general sustained 20 messages a second and lagged at 50. With 2,000, it sustained 10 and lagged at 20. Both ceilings sit near 62,000 frames a second. From the thread's CPU at 10 messages a second, one #general message cost about 34 ms of thread time with 1,000 sockets and 65 ms with 2,000. Lower rates had the same delivery latency, so they are left out of the table. The 2,000-Member run at 2 messages a second had a p95 of 169 ms, an outlier that one run cannot explain.

This burst test ran before audience-scoped fanout. A #general message's audience is every Member, so the change does not lower its cost. It got 6% slower in the [micro-benchmark](#cost-per-publish). The second frame, `read-state.updated`, doubles the frames per #general message. It carries each recipient's server-computed unread and mention counts, which the client shows as they arrive. Folding it into `message.created`, or letting clients compute it, would change the realtime protocol. In the micro-benchmark with 2,000 sockets, computing those read states took about 4 ms of a 12 ms #general publish.

## Reconnect storm

When the server restarts, every client reconnects at once. The first Presence change is announced immediately. Changes that follow within 250 ms of an announcement wait for the next one, and share one session check and one frame per socket (`PRESENCE_ANNOUNCEMENT_GAP_MS` in `src/worker/realtime/hub.ts`).

Measured on 2026-12-23 with `pnpm bench:load --scenario connect`, old and new builds taking turns. Cells show the median and, in parentheses, the range. The time runs until every socket is open and every Member's list of who is online is right. No connection failed and no list was wrong.

| Sockets | Build | Runs | Time | Handshake p95 | Server CPU | Frames | Sent before compression |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | before | 5 | 8.6 s (8.4 to 19.3) | 1.6 s | 8.1 s | 500,483 | 56 MB |
| 1,000 | after | 5 | 0.86 s (0.83 to 0.88) | 0.26 s | 0.62 s | 1,860 | 21 MB |
| 2,000 | before | 3 | 34.8 s (34.0 to 35.2) | 3.4 s | 32.7 s | 2,000,987 | 224 MB |
| 2,000 | after | 3 | 2.06 s (2.02 to 2.29) | 0.40 s | 2.0 s | 8,638 | 92 MB |

The 19.3 s run started while the machine was busy (load 19.5). The limiter before was compressing and writing one `presence.updated` frame per socket per connect. Most of the bytes that are left are the `presence.snapshot` each new socket gets, which lists everyone online.

The test counts sockets only. A real client also asks for its Conversations and Messages again after it reconnects. Tabs that still run a build from before this change get one frame for each Member, so the first restart after the upgrade is slower than the table.

### Before Presence changes were announced together

When the server restarted, every client reconnected at once. Each connect sent a presence update to every socket already connected and checks every connected session, so connecting N sockets costs work proportional to N squared. Doubling from 1,000 to 2,000 sockets took 4.3 times as long:

| Sockets connecting at once | Time until all were connected | Handshake p50 / p95 |
| --- | --- | --- |
| 500 | 2.3 s | 0.5 / 0.8 s |
| 1,000 | 7.9 s | 0.7 / 1.5 s |
| 2,000 | 33 to 35 s | 1.6 to 1.9 / 3.2 to 3.5 s |
| 3,000 | 80 s | 2.6 / 5.1 s |
| 5,000 | 248 s | 5.1 / 9.8 s |

The load generator opened about 100 sockets at a time. While a storm runs, every other request waits behind the connects on the same thread.

Audience-scoped fanout did not change the storm. In the mixed runs above, connecting every socket took the same time on both builds: about 34 s for 2,000 sockets, 53 to 55 s for 2,500, and 80 s for 3,000. Presence is a Workspace-wide event ([ADR 0007](adr/0007-ephemeral-websocket-presence.md)), so each connect still checks and sends to every connected socket.

Most of a storm's time is not JavaScript. A CPU profile of the isolate during a 2,000-socket storm (`--scenario profile-connect`) recorded only 10 to 11 s of samples for a storm of 34 to 39 s. Of those samples, `publishPresenceOnConnect` took 81%, the session check 49%, and `WebSocket.send` 17%. Turning off permessage-deflate in the load generator cut the 2,000-socket storm from 34 s to 21 to 22 s on both builds, in one run each. So the native work of compressing and writing about N²/2 `presence.updated` frames is the largest part of a storm. Making storms faster needs fewer presence frames, for example one batched frame per socket for many connects. The change above does that.

## Idle cost and hibernation

Idle sockets cost memory, not CPU. The `idle` scenario connects sockets in steps and reads `workerd` RSS 10 seconds after each step:

| Open idle sockets | `workerd` RSS MiB |
| --- | --- |
| 0 | 77 |
| 500 | 291 |
| 1,000 | 505 |
| 2,000 | 1,001 |
| 3,000 | 1,488 |
| 3,000, after 60 s idle | 1,488 |

Each added socket cost 437 to 508 KiB. The load generator offers permessage-deflate, as every browser does, and `workerd` accepts it. Without the extension, the 1,750-Member mixed step used 467 MiB instead of 955 MiB, so compression state is about half of the per-socket memory.

WebSocket hibernation does take effect in self-hosted `workerd`, but it frees no memory. A probe build that subclasses `Workspace` only to log each constructor run showed this with 20 idle sockets:

- The Durable Object was constructed once at startup, then again 60 s and 120 s later, while all 20 sockets stayed open. `workerd` had evicted the object and rebuilt it. The 60-second spacing matches the Workspace's scheduled maintenance alarm waking it, which is an inference, not a measurement.
- After 120 s idle, one send reached all 20 sockets.
- RSS was 89 MiB before the idle period and 91 MiB after it.

So hibernation discards the Durable Object's JavaScript state, but the per-socket memory stays. Plan memory for every open tab. The probe build is used for this check only. Every other number uses the unmodified build.

## Search, before the search fix

This scenario measures search as it was at commit `9323076`, before the search fix that is in progress. It is not part of the headline number. It adds one search every 5 minutes per connected Member to the mixed workload, with one or two common words as the query. One run per step:

| Members | Delivery p95 ms | Search p50 / p95 / p99 ms | Busiest thread % mean | Same step without search, busiest thread % |
| --- | --- | --- | --- | --- |
| 1,000 | 68 | 36 / 67 / 104 | 25 | 19 |
| 1,750 | 582 | 74 / 391 / 966 | 69 | 49 |

At 1,750 Members, about 6 searches a second added 20 points of thread CPU, which works out to roughly 35 ms per search. That figure is inferred from the difference between the two steps. That pushed p95 delivery past 250 ms at a step that passes without search. Rerun this scenario after the search fix lands.

## How the test works

- `scripts/bench/load/run.mjs` boots the built app the way `test/harness/app.ts` does. It uses the pinned `workerd` binary, `wrangler.jsonc`, a temporary data directory, and a random port. It streams `workerd` output to a file instead of holding it in memory.
- The environment is production-like, with `ENVIRONMENT=production` and `TRUST_PROXY_CLIENT_IP=true`, as in `env/production.env.example`. There is no TLS and no Caddy. Each simulated Member sends its own `X-Confab-Client-Ip`, as Caddy sets it from the real client address, so per-IP limits see distinct clients.
- No limit was raised for the mixed workload. The burst test raises `MESSAGE_SEND_RATE_LIMIT_MAX` to 1,000,000 because one Member sends far more than the default 120 messages a minute. `MAX_WEBSOCKETS_PER_USER` stays at 16, because each Member holds one socket.
- Seeding skips invite links and PBKDF2. `scripts/bench/load/seed.mjs` completes first-run setup through the real API, so the Durable Object creates the schema and runs every migration. Then it stops `workerd` and writes Members, sessions, conversations, and messages straight into the Durable Object's SQLite file (`<data-dir>/confab-Workspace/<id>.sqlite`). The schema's own triggers check every row. Each Member gets the Admin's password hash and one session row whose token hash is the SHA-256 of a token derived from the seed, as sign-in stores it. Seeding 5,000 Members and 100,000 messages takes about 5 seconds.
- Load generators are separate Node processes, one per 750 Members, up to 8. They record request latency per route, delivery latency per recipient, frame counts, socket closes, CPU, and event-loop lag.
- Each step connects every socket, runs the workload for a 15-second warmup, then measures a 60-second hold, then waits 5 seconds for in-flight work to drain. A sampler reads `/proc/<pid>` every second for `workerd` process CPU, per-thread CPU, RSS, and file descriptors, and for each generator's CPU and RSS.
- A delivery counts as dropped when a Member who kept one socket open for the whole step did not receive a message that the server accepted during the hold. One Member in ten closes and reopens the app during the step and is excluded from that check.

## Not tested

- More than one host. The deployment runs as one `workerd` process with one Durable Object, so another host would not add capacity without a design change.
- Real network latency, packet loss, and slow clients.
- TLS and Caddy in front of `workerd`. Caddy terminates TLS and proxies every request and socket, which costs CPU on the same machine.
- Browsers. No page rendered a frame, and the test does not measure how fast a browser applies 10,000 frames a second.
- Attachments, avatars, edits, deletes, pins, Mentions pages, invites, sign-in, and admin pages.
- Members with more than one tab.
- Runs longer than 80 seconds per step, so slow leaks would not show.
- Any CPU other than the one above.

## Rerun

1. Install dependencies with `pnpm install --frozen-lockfile`.
2. Run the headline ramp. Each step takes about 2 to 7 minutes.

   ```sh
   pnpm bench:load --steps 100,250,500,1000,1500,1750,2000,2500,3000,5000
   ```

3. Repeat the steps near the knee 3 times:

   ```sh
   pnpm bench:load --steps 1500,1750,2000,2500 --runs 3 --out scripts/bench/load/results/mixed-knee.jsonl
   ```

4. Run the other scenarios:

   ```sh
   pnpm bench:load --scenario burst --burst-members 1000
   pnpm bench:load --scenario connect --steps 1000,2000 --messages 5000 --runs 3
   pnpm bench:load --scenario idle
   pnpm bench:load --scenario search --steps 1000,1750
   pnpm bench:load --scenario profile --steps 2000 --hold 20
   pnpm bench:load --scenario profile-connect --steps 2000
   ```

   `profile-connect` records a CPU profile of the isolate while every socket connects, instead of during the hold.

5. To compare against another build, run base and head steps round-robin, with the other build passed through `--worker-config`. Run the publish micro-benchmark on each build with the same Member count:

   ```sh
   pnpm bench:fanout --users 2000 --runs 5 --compare <base-checkout>
   ```

6. Print the tables:

   ```sh
   pnpm bench:load:summary
   ```

Two flags exist for experiments. `--deflate 0` stops the load generator from offering permessage-deflate. `--worker-config <file>` runs a different Worker build, while the seed still uses this repository's build.

Results go to `scripts/bench/load/results/` as JSON lines, one per step, which git ignores. Each line keeps the raw latency histograms, the workload, the seed counts, the machine details, and the load average. `--seed` fixes the workspace shape and the action schedule. `--rate 2` doubles every per-Member rate.
