# Speed and security: instant screens, and a security model that holds

Status: ready-for-agent

Agreed with the maintainer on 2026-12-22. The rules are in `docs/security-model.md`, the limits in
`docs/performance.md`, and the two hard choices in ADR-0012 and ADR-0013.

## Problem Statement

Sending a Message in Confab feels instant. Opening the app and moving around it do not. On a slow
phone it takes about a second to reopen Confab and 0.4 seconds to go back to a Channel that was open
a moment ago.

Confab also protects itself well in many places, but nothing said which protections are rules. New
features could break one without anyone noticing. Checking the code against the agreed rules found
these gaps:

- An Admin can take over a Member's account with a password reset link and read their private Channels
  and DMs. This was confirmed by running it.
- A session that stays in use never ends, and a Member can't see where they are signed in.
- Eleven routes that change something have no rate limit.
- The web proxy runs as root in its container, and the containers have no memory or process limits and
  are not pinned by digest.

## Solution

- Anything a Member has already seen shows at once, from memory while Confab is open and from the
  Device copy when it is reopened. The server's answer then updates it.
- Speed is measured on every pull request, and can't get worse unnoticed.
- Every rule in the security model is true and has a test.

## User Stories

1. As a Member, I want a Conversation I had open to show at once when I go back, so that moving around never makes me wait.
2. As a Member, I want to return to where I was reading in it, so that I don't lose my place.
3. As a Member, I want Messages that arrived meanwhile to be there, so that fast never means out of date.
4. As a Member on a phone, I want the same speed, so that my phone is not the slow way to use Confab.
5. As a Member, I want my Messages on screen as soon as I reopen Confab, so that I can check something in a second.
6. As a Member on a bad connection, I want to see what I had with a clear "Not connected" notice, so that I know it may be old.
7. As a Member on a shared computer, I want to sign in without anything being kept, so that the next person finds nothing.
8. As a Member, I want signing out to remove everything kept on the device, even with no connection, so that signing out means it.
9. As a Member who left a private Channel, I want its Messages gone from my device, so that the Channel stays private.
10. As a Member whose browser blocks storage, I want Confab to work as it does today, so that nothing breaks.
11. As a Member, I want to be warned when an Admin makes a reset link for me, so that I can stop one I didn't ask for.
12. As a Member with email on, I want a reset to go only to my address, so that nobody else can use it.
13. As an Admin, I want to start a reset without seeing the link, so that nobody can suspect me of using it.
14. As an Admin with email off, I want to still be able to help someone who forgot their password.
15. As a Member, I want to see where I'm signed in and end any of those sessions, so that a lost phone is not a risk.
16. As a Member, I want an old sign-in to end after 90 days, so that a stolen one can't be used forever.
17. As a Member, I want two-factor sign-in if I choose it, so that a stolen password or a reset link is not enough.
18. As a Member, I want someone else's runaway script not to slow Confab down for me.
19. As an operator, I want safe container defaults, so that a fault in one can't take down my server.
20. As a contributor, I want a failing check that names the rule or limit I broke, so that I can fix it.

## Implementation Decisions

- The Conversation sync module stays the owner of one Conversation's state. What is new is that it
  outlives the screen: recently opened ones stay in memory, and keep receiving realtime events.
- The Channel list, member list, and Pins are not requested again for every switch. The member list and
  Pins already have realtime events that keep them right.
- Opening Confab asks the server once for what it now asks for in several steps. The access rules of
  each part stay those of the routes it replaces.
- The Device copy is one module that owns reading, writing, limits, and wiping. No other code touches
  the browser's storage for it. It is display only (rule S13).
- The service worker may keep the current build for opening with no connection. It asks the server
  first every time, so a reachable server always decides which build runs.
- The 90 days count from sign-in, not from last use. Existing sessions older than that end at the upgrade,
  which the upgrade notes must say.
- Adding container limits changes what a restore accepts in `compose.yaml`, so older snapshots must
  still restore.
- Security wins over speed. No ticket here removes or delays a server check.

## Testing Decisions

- Test what a Member, an Admin, or a client can see, at the seams that exist: the web transport port,
  HTTP and WebSocket against a running app, and the browser tests.
- One new seam: a speed check that times the journeys in `docs/performance.md` in a browser.
- A security ticket is done when its rule's row in `docs/security-model.md` names the new test and its
  Gap cell is empty.
- The phone tests in Safari's engine must pass for every web change, and a real iPhone decides whether
  the phone limits are met.

## Out of Scope

- More Members per server. Capacity must only not get worse.
- End-to-end encryption, single sign-on, and sending while offline.
- Changing who may remove whom from a private Channel (decided earlier, see SECURITY.md).
- The open tickets about restoring backups in `.scratch/security-hardening/`.
- A release.

## Further Notes

- Measurements of 2026-12-22 are in `docs/performance.md`.
- Tickets 01 to 05 can start now. The speed work is 06 to 09. Two-factor sign-in (10) comes last.
