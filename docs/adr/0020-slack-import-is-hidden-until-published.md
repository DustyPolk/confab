# A Slack import is hidden until it is published, and can be removed

A team that moves from Slack wants its old Channels. An export can have hundreds of thousands of Messages, and whoever makes it could have changed it. **An Admin's browser reads the export and sends its public Channels to the server in small parts. Nobody sees them before the Admin publishes the import, and an Admin can remove one that nobody has used.** This is the one exception to the rule that Confab never deletes a Message, a Channel, or a User.

## Decisions

- **The browser reads the file.** The server never gets the export, so it needs no space for it and no code that unpacks somebody else's archive. Slack's private Channels and direct messages never leave the Admin's computer.
- **Small requests, in order.** One brings at most 200 Messages, so an import doesn't hold up anyone's work. Each Channel remembers the newest Slack time it has. So a part that is sent again after a lost answer changes nothing, and an interrupted import goes on where it stopped.
- **Hidden by the rules that exist.** Until then a Channel of an import is private and has no members. So the access checks of every private Channel hide it, also from the Admin, and no query needs a new condition. Publishing makes it public, 20 Channels at a time.
- **Always new Channels.** Nothing is mixed into a Channel that people here use. When the name is taken, `-slack` is added. That can tell the Admin that a private Channel has the name, so each such name counts against the limit for creating Channels. Names that are free cost nothing, because an export can have hundreds of Channels. So an Admin can try any number of names, and learn up to 10 that exist in 15 minutes. `SECURITY.md` says so.
- **People are found by email address.** The others get a row in `users`, as a webhook has one: no Membership and no password, so they can't sign in, be mentioned, or be alerted. The address in the export isn't stored.
- **Every imported Message says "From Slack".** An export is a file that anyone can edit, so an Admin could make up words of a Member. Confab can't check it, and shows that it doesn't vouch for it. The label comes from the Message's ID, which nothing else can have. Bots get it as `fromSlack`. The author can edit or delete the Message, as their own.
- **Quiet.** Nothing is unread, nobody is mentioned, and no alert goes out.
- **Removing is all or nothing.** It is refused as soon as somebody has written, edited, or made something in one of the Channels, because that would go too. The first request hides all Channels, and further ones delete them in parts. Triggers in the database allow deleting only what belongs to an import that is being removed.

## Considered Options

- **Uploading the ZIP to the server.** Simpler for the browser, but it needs gigabytes of space, a job that runs for minutes in the one Durable Object, and private conversations on the server that nobody asked to import.
- **Importing into Channels that exist.** Old Messages would need places between new ones, and removing the import would be impossible.
- **Private Channels and direct messages.** Their members may not know that an Admin can export them, and those who aren't Members here can't agree.
- **Slack's files.** They aren't in the export, and downloading them takes a token that Slack puts in their addresses. A Message keeps the link to a file, without the token.

## Consequences

- An Admin sees the text of an export because it is on their computer already. Confab gives them nothing new.
- Every Message that a Member wrote is still permanent, also in an imported Channel.
- Reactions, Pins, Favorites, and the Later list don't count as use, so they go with the import.
