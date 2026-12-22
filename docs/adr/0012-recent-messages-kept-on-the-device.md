# Recent Messages are kept on the device and shown before the server answers

Reopening Confab has to wait for the server, which takes most of the time on a phone. So the web app keeps a small Device copy in the browser's storage (the sidebar, names, and the newest Messages of recently opened Conversations, private ones included) and shows it at once, while the server is asked in the background. This gives up some privacy on the device for speed, within the limits in [the security model](../security-model.md#the-device-copy).

## Considered Options

- **Memory only.** Nothing is left on the device, and switching between Conversations gets fast. Reopening still waits for at least one answer from the server, so it can't meet its limit on a slow connection.
- **Leave private Channels and DMs out.** Safer on a shared computer, but those are often the Conversations people open first, and the app would feel fast in some places and slow in others.
- **Encrypt the copy.** The key would have to come from the server, which brings back the wait, or sit beside the copy, which protects nothing.
- **Wait for the server to confirm the session before showing anything.** Closes the short window after someone is removed, and costs the same wait.

## Consequences

- Someone with a Member's unlocked device can read the copy. Sign-out wipes it, and the sign-in page offers not to keep one.
- A removed Member can see what is already on their device until the server answers, or for at most 7 days offline.
- Opening Confab with no connection needs the page itself. The service worker, which until now cached nothing (ADR-0011), may keep the current build and use it only when the server can't be reached, so it still never shows an old build in place of a new one.
- Drafts are kept in the copy too, so that text that was not sent survives a reload. They were not put on the server: nobody else should be able to read what a Member decided not to send. So a Draft written on one device is not on another.
- This is not offline use: nothing can be sent or changed without the server.
