# Scheduled messages are sent from the Durable Object's alarm

A Scheduled message has to go out when its author's app is closed. **The Durable Object's alarm sends it, as its author, through the same functions as any other Message.** Like a Reminder (ADR-0017), it has no request behind it. Unlike a Reminder, it must not be lost.

## Decisions

- **Stored on the server, not in the browser.** A phone that is off can't send anything.
- **Sent once.** The transaction that stores the Message deletes the Scheduled message. So a crash leaves either the one or the other. Each is sent in a transaction of its own, so one that fails holds up no other.
- **Access is checked twice**: when the Message is scheduled and when it is sent. Only the second check counts for what others see. Somebody who left a private Channel in between sends nothing there.
- **One that can't be sent stays, with the reason.** The author sees it on their list and can copy, reschedule, or delete it. Nothing tries again by itself, because a Message that arrives days late can do more harm than one that doesn't arrive.
- **One that is late because the server was off is sent when it starts.** Its author expects it to be sent, and the server can't ask them.
- **The rate limit counts when it is scheduled, not when it is sent.** At most 100 wait for each Member, so the number that can go out at the same moment is limited too.
- **Only the author knows.** No answer, event, or log tells another Member or an Admin what waits, or that anything does.
- **Alerts go out from the Durable Object after the transaction**, with those of a Reminder. An alert can be lost in a crash. The Message can't.

## Considered Options

- **Files too.** An upload that no Message uses is deleted after a day. Keeping it longer needs new rules for the quota and the clean-up, so text only for now.
- **A DM that doesn't exist yet.** Creating it when the time comes would show nobody where the Message waits until then.
- **Let bots schedule.** A program can wait by itself.

## Consequences

- The text of a Scheduled message is in the database and its backups before anyone else can read it, as a Message is.
- A Message can go out up to a second before its time when another one is due just before it. The alarm may run a moment early, and workerd drops one that is then set again for the same time, so what is due within a second counts as due.
- Restoring an older backup can bring back Scheduled messages that were sent since. They are sent when the server starts. The restored database has lost the Messages that they became, so each shows once, but people can be alerted a second time.
