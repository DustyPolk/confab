# 01: The message box loses focus after sending

**What to build:** On a computer, sending a Message leaves the cursor in the message box, so the next Message can be typed at once.

**Blocked by:** None (can start immediately)

**Status:** needs-triage

Found on 2026-12-22 while testing `@channel`, and also on main at 934531e. The message box is disabled while a Message is being sent (`src/web/MessageStream.tsx`). A browser takes focus away from a disabled field, and nothing gives it back, so focus ends up on the page itself.

- [ ] After sending with Enter or the Send button, focus is in the message box again, in Conversations and Threads.
- [ ] A Member who has moved on to another field in the meantime is not pulled back.
- [ ] On a phone, sending doesn't open a keyboard that was closed.
- [ ] A browser test covers the first two.
