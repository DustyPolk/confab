# The server fetches web pages for Link previews

Rule S11 let the server contact only hosts that the operator chose. A Link preview needs the page that somebody linked to. **So with `LINK_PREVIEWS=true`, the server fetches public web pages and their pictures.** It is off by default, and this is an exception to S11. The browsers of the readers still load nothing from other hosts: they get the picture from Confab.

## Decisions

- **A Member picks the address, so the address is not trusted.** The server fetches only `http` and `https`, on the usual port, from a name with a dot in it. It never fetches an IP address in any notation, an address with a user name or password, or Confab itself. It checks each redirect, at most three, and the address of the picture in the same way.
- **workerd refuses private networks.** A public name can lead to a private address, so a check of the name is not enough. workerd checks the address that it connects to, and refuses loopback, private, link-local, and shared ranges. The production configuration doesn't lift that. Tested on workerd 1.20261217.1.
- **Small limits.** Five seconds for the page and five for the picture. It reads the first 512 KB of a page after decompression, and a picture of at most 2 MB and 4096 pixels a side. At most eight run at a time, and a link beyond that gets no preview. Sending is limited per Member already.
- **The site learns little.** It sees the server's address and that the server is Confab. The request has no cookies, no address of the Workspace, and nothing about the Member.
- **What a page says is text.** It becomes plain text on a few lines, without characters that hide or reorder it. The card shows the host of the link, not the name that the page gives itself, because a page can claim any name.
- **The picture is a stored file.** It must be a still PNG, JPEG, WebP, or GIF by its bytes. It is served like an Attachment, only to people who can open the Conversation, and it shares the quota, clean-up, and backups of the other files.
- **Added after the Message.** Sending never waits for a website. The preview is a change of the Message that open tabs hear about, like a Reaction. Nothing is retried.

## Considered Options

- **The browser fetches the page.** Browsers don't let a page read other sites, and every site would learn who reads its link.
- **The sender's browser makes the preview.** The same limit applies, and a Member could write a false preview for a real site.
- **Text without pictures.** No new kind of file to store, but the picture is most of what people want from a preview.
- **A list of allowed sites.** Safer, but somebody has to keep it, and most links would show nothing.

## Consequences

- A Member can make the server request any public page. That includes a link that does something when it is opened, just as opening it would.
- A host with a public address that trusts the server's own address can be reached. An operator who has one blocks it with a firewall rule on `confab-egress`.
- Private links, such as a document that needs a sign-in, show nothing or the title of a sign-in page.
