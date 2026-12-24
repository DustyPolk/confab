# 01: Fetching and storing

**What to build:** After a Message with a link is sent or edited, the server fetches the page and adds a preview.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Nothing is fetched unless `LINK_PREVIEWS=true`.
- [x] The server contacts no IP address, private address, other port, or Confab itself, also after a redirect.
- [x] Time, size, redirects, and the number at a time are limited.
- [x] The request says nothing about the Workspace or the Member, and the log says nothing about the link.
- [x] Only people who can open the Conversation get the picture. Everyone else gets the answer for one that doesn't exist.
- [x] An edit that changes the link, removing the preview, or deleting the Message removes the picture, and a backup holds the others.
