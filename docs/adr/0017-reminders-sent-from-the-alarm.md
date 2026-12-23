# Reminders are sent from the Workspace Durable Object's alarm

ADR-0011 has the stateless Worker send every push, after the request that caused it. A Reminder comes due without a request: only an alarm in the Workspace Durable Object knows the time. **So the alarm handler sends the pushes for Reminders itself, after its transaction has committed and through `ctx.waitUntil`.** Everything else still sends from the Worker.

## Decisions

- **Marked first, sent second.** One transaction checks access, marks the Reminder as due, and reads the devices to alert. Nothing is sent before it commits. A crash or a repeated alarm can lose a push, but never sends one twice. The entry on the Later list stays marked as due, so the Reminder itself isn't lost.
- **Nothing waits for a push service.** The handler doesn't await the sending, so a slow or dead service holds up neither chat nor the next alarm. As in ADR-0011, there is no retry and no queue.
- **The same sender, hosts, and limits.** The rules for push services in ADR-0011 hold here too, and without `PUSH_NOTIFICATIONS=true` nothing is sent (rule S11).

## Considered Options

- **Alerting only while Confab is open.** No exception would be needed, but a Reminder matters most when Confab is closed.
- **A Worker that asks every minute what is due.** It keeps all sending in the Worker, but needs a second timer beside the alarm that already exists, and wakes the server for nothing most of the time.
- **The alarm calls back into the Worker.** It moves the same request one step further away, and adds a way in that has to be protected.

## Consequences

- The Durable Object now makes requests to other hosts. They run beside chat in the same thread, so Reminders that come due together are handled in batches.
- The Durable Object has one alarm, shared with maintenance. Reminders must count as due work wherever that alarm is set, also after a failed sweep.
