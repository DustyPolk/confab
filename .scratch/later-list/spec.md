# Later: save a Message and be reminded

**Status:** ready-for-agent

Pins belong to everyone in a Conversation. There is no private way to say "I have to deal with this". This
ships in two pull requests:

1. The Later list (tickets 01 and 02).
2. Reminders (tickets 03 and 04).

Not part of this: reminders without a Message, reminders for other people, repeating reminders, folders,
notes on an entry, a history of finished entries, and scheduled Messages.

## Words

`GLOSSARY.md` rules out "bookmark" for a Pin and "saved message" for a Draft. Add these two:

- **Later list**: a Member's private list of Messages to come back to.
- **Reminder**: a time at which Confab alerts a Member about one Message on their Later list.

In the code, `later-screen` already means a screen that loads late. Name the new files `later-list`.

## Decisions

- Only the Member sees their list. Not the author, not an Admin. The Operator can read it, like everything
  in the database.
- An entry points to the Message and copies none of its text. An edit shows, and a deletion removes the entry.
- An entry in a Conversation the Member lost access to is hidden, and its Reminder doesn't fire. It is there
  again if they get access back.
- "Done" removes an entry, with a short time to undo it.
- At most 500 entries for each Member. The app says so when the list is full.
- A Reminder is at most one year ahead and accurate to about a minute.
- A Reminder fires also in a muted Conversation, and during quiet hours: the Member picked that time.
- A Reminder that came due while the server was off fires when it starts.
- Each Reminder alerts at most once on each device. A lost push isn't sent again, but the entry stays marked
  as due until the Member deals with it.
- The list is not kept in the Device copy.

## Rules it touches

S1, S2, S4, S5, S9, and S12. Ticket 03 departs from ADR-0011, as ADR-0017 allows.
