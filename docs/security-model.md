# Security model

The rules that every change to Confab must keep. [SECURITY.md](../SECURITY.md) describes the
protections in detail and how to report a problem. This page says what must stay true.

## Who we defend against

| Who | What they must not be able to do |
| --- | --- |
| A stranger on the internet | Sign in, read anything, or learn who has an account |
| A Member | See or change more than their Memberships allow, or take the Workspace down for others |
| An Admin | Read a private Channel or DM they are not in |

We trust whoever runs the server (the operator). They can read the database, the files, and every
backup. So Confab has no end-to-end encryption, and must not suggest that it does.

We don't defend against someone who controls a Member's unlocked device or browser. We limit what
they find there (rule S13).

## When security and speed conflict

Security wins. A permission check is never skipped, delayed, or answered from a cache to save time.
An exception needs the maintainer's approval and an ADR that says what is given up.

## Rules

A rule's number never changes and is never reused. **Checked by** names the tests that fail when the
rule is broken. **Gap** names the ticket for a part that is not true yet; a rule with a gap is still a
rule, and new code must keep it.

| Rule | What must be true | Checked by | Gap |
| --- | --- | --- | --- |
| S1 | Every API route declares who may call it: anyone, a webhook's address, a bot's key, a Member, or an Admin. | `test/unit/router.test.ts` | |
| S2 | The server decides access from current membership, in the same transaction as the read or write. A bot is in a Channel only while its maker is, and reads only the Threads it takes part in unless its maker lets it read everything (ADR-0016). What the web app hides is never the protection. | `test/integration/security-authz-audit.test.ts`, `test/integration/channel-content-access.test.ts`, `test/integration/opening.test.ts`, `test/integration/later-list.test.ts`, `test/integration/thread-list.test.ts`, `test/integration/mark-unread.test.ts`, `test/integration/channel-archive.test.ts`, `test/integration/bots.test.ts`, `test/integration/custom-status.test.ts`, `test/integration/alert-settings.test.ts`, `test/integration/custom-emoji.test.ts`, `test/integration/link-previews.test.ts`, `test/integration/scheduled-messages.test.ts`, `test/integration/favorites.test.ts`, `test/integration/voice-messages.test.ts`, `test/integration/polls.test.ts`, `test/integration/slack-import.test.ts`, `test/integration/attachment-previews.test.ts` | |
| S3 | An Admin has no way into a private Channel or DM they are not in, directly or by taking over an account. The one known exception is a password reset link while email is off, for a Member without two-factor sign-in (SECURITY.md, "Known limits"). | `test/integration/security-authz-audit.test.ts`, `test/integration/group-dms.test.ts`, `test/integration/admin-reset-links.test.ts`, `test/integration/opening.test.ts`, `test/integration/slack-import.test.ts` | |
| S4 | Something a person can't access answers exactly like something that doesn't exist. The one known exception is a taken Channel name (SECURITY.md, "Known limits"). | `test/integration/http-hardening.test.ts`, `test/integration/channel-content-access.test.ts`, `test/integration/projects.test.ts`, `test/integration/opening.test.ts`, `test/integration/later-list.test.ts`, `test/integration/thread-list.test.ts`, `test/integration/mark-unread.test.ts`, `test/unit/channel-rename.test.ts`, `test/integration/link-previews.test.ts`, `test/integration/scheduled-messages.test.ts`, `test/integration/favorites.test.ts`, `test/integration/voice-messages.test.ts`, `test/integration/polls.test.ts`, `test/integration/slack-import.test.ts`, `test/integration/attachment-previews.test.ts` | |
| S5 | Realtime events, push notifications, search, and Mentions follow the same access rule as opening the Conversation. | `test/unit/security-fanout-audience.test.ts`, `test/unit/channel-mentions.test.ts`, `test/unit/search-access-parity.test.ts`, `test/integration/push.test.ts`, `test/integration/reminders.test.ts`, `test/integration/mark-unread.test.ts`, `test/integration/scheduled-messages.test.ts`, `test/integration/favorites.test.ts`, `test/integration/polls.test.ts`, `test/integration/slack-import.test.ts` | |
| S6 | Passwords are stored only as slow, salted hashes. Session, Invite, reset, and setup tokens, and the keys of bots, are 256 random bits, stored only as hashes, and never put in a path or query string. So are two-factor recovery codes (80 bits). The one secret stored readable is a Member's authenticator key, which the server needs to check codes; every backup contains it. The one secret in a path is that of an incoming webhook, which can only post to one Channel; both logs mask it (ADR-0015). | `test/unit/password.test.ts`, `test/unit/tokens.test.ts`, `test/integration/password-resets.test.ts`, `test/integration/two-factor.test.ts`, `test/integration/webhooks.test.ts`, `test/integration/bots.test.ts` | |
| S7 | A session lives on the server, ends the moment it is revoked, and lasts at most 90 days from sign-in; changing the password does not start them again. A Member can see and end their own sessions. A bot's key is not a session: only the bot routes take it, making one takes the password and the second step of rule S15, and it ends when its maker's password changes or the bot stops (ADR-0016). | `test/unit/session.test.ts`, `test/integration/auth.test.ts`, `test/integration/sessions.test.ts`, `test/integration/bots.test.ts`, `test/unit/bots-migration.test.ts` | |
| S8 | The session cookie can't be read by scripts or sent over plain HTTP in production. Every request that changes something must come from exactly `APP_URL`. The exceptions are posting to a webhook's address (ADR-0015) and the bot routes (ADR-0016), which read no cookie. | `test/integration/browser-surface-security.test.ts`, `test/unit/worker/webhook-routes.test.ts`, `test/unit/worker/bot-routes.test.ts` | |
| S9 | Every request body has a size limit. Every route that writes, sends, or searches has a rate limit, except signing out. A request with no valid session or bot key is refused without being counted. Confirming two-factor set-up counts as trying a sign-in code only while a set-up is waiting, which takes the password. | `test/unit/worker/route-rate-limits.test.ts`, `test/integration/route-rate-limits.test.ts`, `test/unit/http-body.test.ts`, `test/unit/rate-limit.test.ts`, `test/integration/custom-emoji.test.ts`, `test/integration/link-previews.test.ts`, `test/integration/slack-import.test.ts`, `test/integration/attachment-previews.test.ts` | |
| S10 | Nothing a person writes or uploads runs as code. No raw HTML, no inline scripts, and uploads are served in a sandbox. | `test/browser/security-xss.spec.ts`, `test/integration/browser-surface-security.test.ts`, `test/integration/custom-emoji.test.ts`, `test/integration/link-previews.test.ts`, `test/integration/voice-messages.test.ts`, `test/integration/attachments.test.ts`, `test/integration/attachment-previews.test.ts` | |
| S11 | The browser loads nothing from other hosts. The server contacts only the operator's mail host, known push services, and, for Link previews, the public websites that Messages link to (ADR-0018), and each only when turned on. | `test/browser/smoke.spec.ts`, `test/integration/push.test.ts`, `test/integration/reminders.test.ts`, `test/unit/mail-config.test.ts`, `test/browser/custom-emoji.spec.ts`, `test/integration/link-previews.test.ts`, `test/unit/link-previews.test.ts` | |
| S12 | Logs hold a fixed set of fields: never Message text, passwords, cookies, or tokens. The one exception is the first-run setup token, while setup is open. | `test/unit/logging.test.ts`, `test/integration/logging.test.ts`, `test/integration/reminders.test.ts`, `test/unit/container-hardening.test.ts`, `test/integration/link-previews.test.ts` | |
| S13 | A device keeps only what the [Device copy](#the-device-copy) section allows, and wipes it when that section says. | `test/browser/device-copy.spec.ts`, `test/integration/opening.test.ts`, `test/unit/opened-conversations.test.ts` | |
| S14 | Production containers run without root, with no spare privileges, with memory and process limits, from images pinned by digest. The one exception is Confab's own image, which is named by version (ADR-0010). | `test/unit/container-hardening.test.ts` | |
| S15 | A Member who turned on two-factor sign-in gets no new session without a code that was never used before. No reset link and no Admin action turns it off or gets past it: only the Member can, or the operator on the server itself. The sign-in answer mentions it only to someone with the right password. The Member's other devices are told when it is turned on or off, or a recovery code is used. | `test/integration/two-factor.test.ts`, `test/unit/two-factor.test.ts`, `test/browser/two-factor.spec.ts` | |

A new way to get a session must also ask for the second step of rule S15.
[ADR-0014](adr/0014-two-factor-sign-in.md) lists the ways there are, and says how it is stored.

## The Device copy

Confab shows it at once on opening, while it asks the server. These limits are part of rule S13, and
`src/web/device-copy.ts` is the only code that reads, writes, or wipes it.
[ADR-0012](adr/0012-recent-messages-kept-on-the-device.md) says why it exists.

- **Kept:** the sidebar, people's names, and the newest 50 Messages of each of the 30 most recently
  opened Conversations, private Channels and DMs included. Also the text of every Draft.
- **Never kept:** Attachment files, Notes, Whiteboards, Projects, search results, passwords, or tokens.
- **All of it is wiped** at sign-out (even if the server can't be reached), when the server says the
  session has ended, when a different Member signs in, and when Confab opens more than 7 days after
  the server last answered.
- **One Conversation is wiped** when the Member loses access to it, or 7 days after the server last
  refreshed it. That also bounds how long a deleted Message can stay on a device that missed the deletion.
  Its Drafts are wiped only when access ends, or when they are sent or emptied: the Member wrote them.
- **An update of Confab** starts a new copy and keeps only the Drafts, which the server can't send again.
- **Drafts never leave the device.** The server gets the text only when the Member sends it.
- **Nothing is kept** when the Member chose "Don't keep Messages on this device" at sign-in. The
  server remembers that choice with the session, also when changing the password renews it.
- **It is only for display.** The server still checks every request. Nothing in the copy grants access.
- **Several tabs share one copy.** Wiping it changes its key, and a tab can write only under the key it
  read before it asked the server who is signed in. So no tab writes back what another one wiped.
- **Nothing is sent for the wrong Member.** Until the server says who is signed in, every other request
  waits. If someone else is, those requests are never sent.
- **A sign-out without a connection** also has to end the session on the server. The device remembers
  that, shows only the sign-in page until then, and tells the server as soon as it can be reached.

Separately, the service worker keeps the files of the web app itself, which hold nothing about anyone.
It uses them only when the server can't be reached.

It may show before the server answers. So someone who was just removed can briefly see Messages
already on their device, and keeps seeing them while it is offline, for at most 7 days.

## What an open tab keeps in memory

A tab keeps the 30 Conversations opened last, so that going back to one shows it at once. This is for
display only. The newest Messages of each go into the Device copy, within its limits. A Conversation is
dropped as soon as the tab learns that the Member lost access: from the realtime event, from the
Conversation list after a lost connection, or from a refused request. Signing out drops everything.
`test/unit/opened-conversations.test.ts` and `test/browser/opened-conversations.spec.ts` check this.

A Message kept this way also keeps the first picture of each of its videos that was on screen
(`src/web/video-picture.ts`). The picture goes when the Message goes, and never into the Device copy.
`test/browser/video-picture.spec.ts` checks that none is left after access ends, or after a reload.

## Changing Confab

1. Read the rules that your change touches. A new route touches at least S1, S2, S4, and S9.
2. Add or extend a test under **Checked by**.
3. If the change can't keep a rule, stop and ask. Don't add a gap to get a change merged.
4. When you close a gap, clear its cell and name the test that now checks it.

`test/unit/security-model.test.ts` fails when a rule has neither a test nor a gap, when a test or
ticket it names is missing, or when a gap's ticket is already done.
