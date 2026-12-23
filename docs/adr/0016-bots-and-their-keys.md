# Bots, and the keys their programs use

People want programs in their Channels that answer, and not only tools that post (ADR-0015). Such a program runs outside Confab and needs a name, a way in, and limits on what it reaches. **A bot is a User with a Membership and a maker. Its program sends a key in the `Authorization` header, and only the routes under `/api/bot/` take one.**

## A bot never reaches more than its maker

- **It is in a Channel only while its maker is.** It leaves at the same moment, in the same transaction. Otherwise somebody who was removed from a private Channel could stay in it through a bot.
- **It stops for good when its maker is deactivated**, and reactivating them doesn't start it. Its maker or an Admin can also stop it. A stopped bot never starts again, so an Admin's decision holds.
- **An Admin sees every bot's name and maker, and not its Channels.** A list of those would name private ones (ADR-0003). Stopping a bot doesn't reveal them either.

Triggers in the database hold these rules, because a bot has to follow its maker on every way out of a Channel, also on one that is added later. The code still checks first, to answer with a clear error.

## What is only for people

With a Membership, a bot would also get what people have. It can't sign in, be an Admin, get a reset link, be in a DM, be assigned a Task, or make bots. Triggers refuse what would do the most harm: a session, a reset link, the Admin role, a DM, and a bot's own bot.

IDs of bots start with `bot_`, so that everything that shows an author can label it. A bot can have any name, also a colleague's. The label is in Channels, Threads, Pins, search, Mentions, lists of members, and notifications.

## What it reads

- **A new bot reads the Threads it takes part in, and nothing else.** A Mention by its Handle makes it take part, like a person. It then reads the whole Thread, because an answer needs what came before. `@channel` and `@here` don't reach it.
- **Its maker can let it read everything in its Channels.** The Members list of each Channel says which of the two it is, because the others there can't see what a program does with their Messages.
- **It never gets Messages from before it was added**, except in a Thread it reads. A switch to everything also covers what its program hasn't picked up yet.

The server decides this for each Message, in the same transaction as the check of the key and the Channels.

The program asks for new Messages and can wait up to 10 seconds for one (`POST /api/bot/updates`). Its place in each Channel is its read position. It moves only when the program sends back the cursor of an earlier answer. A program that stopped halfway gets the same Messages again, and one that was off gets what it missed. If it answers under an `id` made from the Message's own, it never answers twice.

## The key

- 256 random bits, shown once, and stored only as a SHA-256 hash, like every other token. It travels in a header, so rule S6 needs no exception.
- **Making a bot or a new key takes the password, and a code when two-factor sign-in is on.** A key lasts longer than a session. Someone at an unlocked computer must not be able to take one with them.
- **A new password for the maker ends the keys of all their bots**, whether they changed it or used a reset link. Whoever knew the old password may have made one. The bots stay in their Channels, and each works again once its maker gives it a new key.
- The server looks the key up in the same transaction as the read or write, so an ended key does nothing.

## The other rules it touches

- **S1:** the route table has a fifth kind of route, `bot`. Its handler gets the hash of the key and nothing about a session.
- **S7:** a key is not a session. It has no end date and isn't listed under Devices. It is listed under Bots, and ends in the ways above.
- **S8:** programs send no `Origin`, so this kind of route skips that check, as webhooks do. It reads no cookie, so another website can't use a signed-in browser for it. A test lists the routes of this kind.

## Considered Options

- **A session for the bot.** Then every route would be open to it, and each one that is only for people would need a refusal. A few routes of its own are easier to keep right.
- **No Membership, as for webhooks.** A webhook only posts to one Channel. A bot is mentioned, takes part in Threads, and reads, so it would need a second copy of the access checks.
- **Only Admins make bots.** A Member can already run a script with their own password, which reaches more than a bot does.
- **Confab calls the bot's program.** The server would have to contact hosts that Members choose, which rule S11 rules out. The program would need a public address too.
- **The WebSocket that the web app uses.** It doesn't replay what a client missed, so a bot would need a second way to catch up.
- **Bots that belong to nobody.** They would keep running after the person who knows them has left.

## Consequences

- When a maker leaves, a bot that others rely on goes too. Somebody else has to make a new one, with another Handle.
- The Handle of a stopped bot stays used, like every Handle.
- Whoever has the key can read and post as the bot until it is replaced.
- A program that waits holds up a restart of the server for up to 10 seconds, which is why it can't wait longer.
- Each Message costs more work for each waiting bot that may read it.
- A Mention added later by editing a Message makes the bot take part in its Thread. It doesn't send the bot that Message if the bot has moved past it, or was already sent a cursor that covers it. The same goes for a switch to everything.
