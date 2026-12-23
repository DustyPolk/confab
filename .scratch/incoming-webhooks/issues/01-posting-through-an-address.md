# 01: Post through a secret address

**What to build:** A script can post a Message into one Channel with nothing but an address.

**Blocked by:** None, can start right away

**Status:** done

- [x] A POST with JSON `text` shows up in the Channel at once, under the name of the webhook, and answers `ok`.
- [x] The address is stored as a hash, and masked in the logs of the Worker and of Caddy.
- [x] It can only post. No cookie, session, or other route is involved.
- [x] Limits: 60 Messages a minute per webhook, 10 webhooks per Channel, 1 MB per request. Long text is cut.
- [x] It stops when its maker leaves or is deactivated, and while the Channel is archived.
- [x] The webhook's author can't sign in, be mentioned, or be listed as a person.
