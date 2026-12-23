# Threads view and mark unread

**Status:** ready-for-agent

Unread Replies show only on their Thread, so people miss them. And a Message that was opened can't be put
back for later. This ships in two pull requests:

1. A Threads view (tickets 01 and 02).
2. Mark unread (tickets 03 and 04).

Not part of this: following or leaving a Thread by hand, "mark everything read", replying from the Threads
view, and read receipts.

## Decisions

- The Threads view lists the Threads the Member takes part in, as `GLOSSARY.md` defines a Thread
  participant. Nobody else sees the list.
- The Thread with the newest live Reply comes first. A Thread with no live Reply isn't listed.
- Opening the view marks nothing read. Opening a Thread does, as today.
- The badge counts Threads with unread Replies, not Replies. Threads in muted Conversations are listed but
  don't count.
- "Mark unread" puts the read position just before the chosen Message, so everything after it is unread too.
- It is offered on Messages by others, webhooks and bots included. A Member's own Messages never count as
  unread, so marking one would show nothing.
- On a Reply it is offered only to Thread participants. Nobody else has a read position in the Thread.
- After marking, no open tab may mark the Conversation or Thread read by itself until the Member opens it again.
- Marking unread sends no alert and no push notification.
- A bot's read position is its place in a Channel (ADR-0016). It still only moves forward.

## What stands in the way today

- Triggers from Migration 10 refuse to move a read position back: `conversation_read_positions_monotonic`
  and `thread_participants_read_sequence_monotonic`.
- `isNewerReadState` in `src/shared/read-state.ts` orders states by read position, so the app would drop a
  position that moved back as out of date.
- `useReadMarker` in `src/web/use-read-marker.ts` marks an open Conversation read again on focus or a new
  Message.

A revision on each read position solves the first two: it grows with every change, in either direction, and
decides which state is newer.

## Rules it touches

S1, S2, S4, S5, and S9 in `docs/security-model.md`. Reopening Confab stays at 2 requests, and switching to an
opened Conversation at 0 (`docs/performance.md`).
