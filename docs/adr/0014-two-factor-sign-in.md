# Two-factor sign-in, and who can turn it off

A stolen password or reset link was enough to get into an account, and with email off an Admin can always make a reset link (ADR-0013). So a Member can now ask Confab to also want a code from an authenticator app (TOTP, RFC 6238) at sign-in. It is optional, and nobody else can require it, turn it on, or see who uses it.

Neither a password reset nor an Admin action gets past it. Someone who loses both the app and the recovery codes needs whoever runs the server. **The operator puts that person's Handle in `TURN_OFF_TWO_FACTOR_FOR` and restarts.** It works once: the first start that sees a Handle uses it up, whatever comes of it, so a setting that was left in place doesn't turn it off again after the Member turns it back on. A start without the setting makes it usable again. A Handle that matches nobody is logged as an error at each start, and Confab keeps running. There is no way to do this over the network, and the Member is told on their devices.

## How a session can be made

- **Sign-in** wants the code. The browser sends email, password, and code together, so the server keeps no half-finished sign-in that could be stolen or continued. Only a correct password is answered with "a code is needed". Every other failure is the same answer as before, so a stranger learns nothing new. Someone who has the password does learn that a second step exists.
- **A password reset**, by an Admin or by email, never makes a session. It ends all of them, and the next sign-in wants the code.
- **Accepting an Invite** and **first-run setup** only make new accounts, which can't have it on yet.
- **Changing the password** renews a session that is already signed in, and leaves two-factor sign-in on. The renewed session keeps the date of the sign-in, so its 90 days go on. Otherwise somebody with a stolen session and the password could renew it forever without a code.

Turning it on doesn't sign out other devices. They are told, and the Member can end them under Devices.

## What is stored

- **The authenticator key, readable, in the database.** The server has to compute codes from it, so a hash is impossible. **Every backup and snapshot contains it.** Someone with a backup can make codes, but still needs the password, which is there only as a slow hash. We don't encrypt the key: the encryption key would be in `env/production.env`, which the operator has and every snapshot holds too. It is sent to the browser only during set-up, and never logged.
- **Recovery codes only as SHA-256 hashes.** Each of the ten has 80 random bits, so a slow hash adds nothing. Each works once.
- **The last code used**, so that it, or an older one, can't be used again.

## Guessing

Codes are limited to 10 wrong tries an hour for each account, across all IP addresses, on top of the sign-in limits. Recovery codes are not part of that limit, because guessing 80 bits is hopeless. So somebody who has the password can block app codes for an hour, but can't keep out a Member who has a recovery code.

## Considered Options

- **An Admin can turn it off.** Then an Admin could reset the password too and read private Channels, which ADR-0003 rules out.
- **A command or page for the operator.** One more way in to protect. Changing the env file already takes full control of the server.
- **A half-finished sign-in on the server** after the password. One more kind of token to expire, revoke, and limit.
- **Passkeys.** Stronger, because they can't be phished, but tied to the domain and harder to recover. They can be added later beside this.
- **A package for the codes and the QR code.** Web Crypto does the first. The second is one small file, tested against another encoder's output, and nothing leaves the browser.

## Consequences

- A code can be phished together with the password. We accept that.
- Someone who holds a Member's signed-in browser and their password can turn it on and lock them out. The operator can undo that.
- Restoring an old backup brings back the two-factor state of that moment, including recovery codes used since.
- The operator must check who is asking before turning it off. Confab can't.
