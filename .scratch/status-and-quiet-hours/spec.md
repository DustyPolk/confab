# Custom status and quiet hours

**Status:** ready-for-agent

Members can't say that they are away or busy, and a phone with push notifications on can ring at night. This
ships in two pull requests that don't depend on each other:

1. Custom status (tickets 01 and 02).
2. Quiet hours and pausing (tickets 03 and 04).

Not part of this: showing as offline, a status from a calendar, an answer sent automatically, a way to get
through somebody's quiet hours, different hours for each day, and quiet hours for a whole Workspace.

## Words

`GLOSSARY.md` rules out "status" for Presence, and a Task has a status of its own. Always write these in full:

- **Custom status**: an emoji and a short text that a Member shows to everyone in the Workspace.
- **Quiet hours**: the time each day when Confab doesn't alert a Member.
- **Pause**: no alerts until a time the Member picks.

## Decisions

- A Custom status is one Unicode emoji, up to 80 characters of plain text, or both. Every Member can see it.
- It can end at a time. No timer is needed: the server and the app both treat an ended one as gone.
- It changes nothing about Presence or alerts.
- Quiet hours are one start and one end, on the days of the week that the Member picks. They may go past
  midnight, and then belong to the day they start on.
- Quiet hours and Pause belong to the Member, not to a device. Every device follows them.
- They are private. Nobody else, Admins included, can see that alerts are off. A Custom status is the way to
  tell people.
- While they last there is no push notification, desktop notification, or sound. Unread marks, badges, and
  the tab title stay as they are.
- What was held back isn't sent later. It waits as unread.
- A Reminder (`.scratch/later-list/`) still alerts, because the Member picked its time.
- The time zone is stored with Quiet hours and changes only when the Member says so.
- Bots and webhooks have neither.

## Rules it touches

S1, S2, S5, S9, and S10. ADR-0007 stays as it is: a Custom status is stored data and not Presence, and the
WebSocket still only sends to the browser.
