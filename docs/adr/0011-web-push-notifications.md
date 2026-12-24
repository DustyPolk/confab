# Phone notifications by standard Web Push from an installable web app, off by default

Confab reaches a closed phone or browser with Web Push (RFC 8030, 8291, and 8292) instead of native apps. The SPA has a web app manifest, so people add it to their home screen, and a service worker that shows notifications (ADR-0012 also lets it keep the current build). It is off unless `PUSH_NOTIFICATIONS=true`, and a deployment without it behaves exactly as before.

A push goes from the server to the browser vendor's push service (Google, Apple, Mozilla, or Microsoft), which wakes the device. The content is encrypted for that one browser, so the vendor sees the device, the time, and the size, but not who wrote or what they said.

## Decisions

- **Sent by the Worker, after commit.** (Reminders and Scheduled messages are the exceptions: ADR-0017 and ADR-0019.) As with email (ADR 0008), the stateless Worker sends after the Workspace Durable Object has committed, from `ctx.waitUntil`, with no retry and no queue. A push pending when workerd stops is lost; the Message is stored and shows as unread.
- **A three-second wait, then current state decides.** The Worker asks the Durable Object which devices to notify three seconds after the send. A Member who has read the Message by then is skipped, so a phone stays quiet while its owner reads on a computer. A deleted Message, a lost membership, and an ended session are caught by the same read. The rules for who is alerted match the page's own alerts.
- **A subscription belongs to a session.** Signing out, a password reset, deactivation, or 30 days without opening Confab ends the session and with it the notifications. The SPA hands its subscription to the new session at the next sign-in, or drops it when a different Member signs in.
- **The server's key pair lives in the Workspace database.** It is made on first use, so there is nothing to configure, and every backup holds it. A backup already holds everything the key protects.
- **Only known push services.** The endpoint URL comes from the browser, so the Worker accepts only the four vendors' hosts, over https on the default port, and follows no redirect. `PUSH_EXTRA_HOSTS` adds exact hosts for a self-hosted push service. workerd still refuses private addresses.
- **The email override opens the network.** `compose.email.yaml` already gives workerd a route out, and a Compose network cannot filter by destination, so a second override would open the same thing. The backup and restore scripts validate exactly the two file lists they know, so push reuses that file, whose name is now narrower than its use.

## Considered Options

- **Native apps** - app store accounts, review, and two more codebases, and each self-hosted server would need the publisher's push credentials or a relay.
- **A relay service run by the project** - every deployment would depend on it.
- **The `web-push` npm package** - it targets Node's `crypto` and `https`; WebCrypto and `fetch` do the same in about 200 lines, checked against the RFC 8291 example.
- **Sending at once** - every phone would buzz for Messages its owner is reading.

## Consequences

- iPhone and iPad need iOS 16.4 or later and Confab opened from the Home Screen. A Safari tab there has no push.
- A computer left with a Conversation open and visible marks its Messages read, so the phone stays quiet for them.
- Tests cannot reach a real push service. An HTTPS stand-in checks the token and decrypts the message, with workerd under the Cap'n Proto launch the email tests use. Delivery through each vendor has to be checked by hand on a real device, with "Send test".
