# 03: Reminders on the server

**What to build:** An entry on the Later list can have a time, and Confab alerts the Member then.

**Blocked by:** 01

**Status:** done

**Decided:** the alarm handler sends the push itself, after the transaction and through `ctx.waitUntil`
([ADR-0017](../../../docs/adr/0017-reminders-sent-from-the-alarm.md)).

- [x] A Member can set, change, and remove the time of an entry. The app sends an exact moment, so the server needs no time zone.
- [x] A time in the past or more than a year ahead is refused.
- [x] When it comes due, the entry is marked as due in one transaction, and then the Member's open tabs and their devices with push notifications are alerted.
- [x] It is marked before anything is sent, so a crash or a retry never alerts twice.
- [x] Access is checked at that moment. A Reminder for a deleted Message, a Conversation the Member lost, or a deactivated Member sends nothing. After access comes back, one whose time has passed shows as due without an alert.
- [x] Reminders that came due while the server was off fire soon after it starts.
- [x] Many at the same time are handled in batches, and chat keeps working meanwhile.
- [x] The opening answer says how many Reminders are due, without another request.
- [x] Without `PUSH_NOTIFICATIONS=true`, nothing is sent to a push service (rule S11).
- [x] Logs hold no Message text and don't say whose Reminder it was (rule S12).
- [x] Tests cover a restart before the time, a failing push service, and a failing maintenance sweep.

**Notes**

- The Durable Object has one alarm, shared with maintenance. Add the next Reminder to `computeNextMaintenanceAlarmAt` as due work, and to the error path of `runMaintenance` in `src/worker/workspace.ts`, which sets its own alarm. Otherwise a failed sweep delays Reminders.
- Setting a Reminder has to move the alarm forward if it is sooner (`ensureScheduledAlarm`).
- workerd drops an alarm that its own handler sets for the time that is running. `searchIndexRebuildDueAt` shows how to avoid that.
- `planMessagePush` skips a Message that was read, so a Reminder needs a plan of its own.
