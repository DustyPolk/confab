# 04: Quiet hours in the app

**What to build:** Turn alerts off for an hour or every night, and see that they are off.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] The Member's own menu has "Pause notifications": 30 minutes, 1 hour, 2 hours, until tomorrow at 9:00, or a time of choice.
- [ ] The notification settings have Quiet hours, with start, end, and days. They are off at first.
- [ ] While alerts are off, the app shows a small mark to the Member only, says until when, and offers to turn them on again. Turning them on during Quiet hours lasts until those hours end.
- [ ] Open tabs show no desktop notification and play no sound (`src/web/browser-alerts.ts`). Unread marks and badges stay.
- [ ] It starts and ends on time in a tab that stays open, also after the computer slept.
- [ ] A change on one device counts on the others at once.
- [ ] When the device is in another time zone than the stored one, the settings say so and offer to change it. Nothing changes by itself.
- [ ] The setting says that other people don't see it.
- [ ] It works on a phone, with the keyboard, and with a screen reader.
- [ ] The README, feature reference, glossary, and CHANGELOG describe it.
