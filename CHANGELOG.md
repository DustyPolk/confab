# Changelog

All notable changes to Confab are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are pre-1.0 beta releases, so
minor versions may change behavior. Detailed notes, verification evidence, and known limitations
are in [docs/release-notes.md](docs/release-notes.md).

Before the public release of 0.2.0-beta.1, this project was called "Team Chat", so older commits and records use that name.

## [Unreleased]

### Fixed

- A video that was on screen shows its first picture at once when you come back to its Conversation. It was black until
  the video had loaded again, and on an iPhone also while a swipe moved the screen.
- Scheduled messages for the same time are listed in the order in which they were scheduled, and always go out in that
  order. The list showed them in a random order. Two that were scheduled within the same millisecond could also be sent
  the wrong way round.
- A Thread or Conversation that you marked unread and opened again at once is read, also on a slow connection. Before, it
  could stay unread until you left it and came back.
- In the Home Screen app on an iPhone, swiping back or forward shows your theme's background behind the two screens. It
  showed white, also in dark themes. An iPhone may keep the old color until you remove the app and add it to the Home
  Screen again. Before you add it, choose your theme in Safari.
- Opening a Note, and showing what others write in it, now take time that grows only with the size of the Note.
- A Note still opens and saves when one of its saved changes is damaged.

## [0.8.3-beta.1] - 2026-12-24

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 52 to 53 (Migration 53: Photo previews).
- **Check out the new release before you upgrade, as the upgrade steps say.** Older backup scripts can't take an online
  backup of the migrated database. They warn "Upgrade the backup scripts" and stop chat for each backup instead, or fail
  with `CONFAB_BACKUP_ONLINE_FALLBACK=fail`.
- Only photos and videos sent after the upgrade, from a page that was opened or reloaded after it, lose the place, time,
  and camera. Those sent before keep them.
- No setting has to change. New and optional: `ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_*`.

### Added

- Videos play inside Confab. MP4, MOV, and WebM files, which include the videos of iPhones, show a player with the first
  picture instead of only a download. When the browser can't play one, it says so and the download stays.

### Changed

- A photo or video sent as an Attachment no longer says where and when it was taken, or with what camera. The browser
  takes that out before the upload, from JPEG, PNG, WebP, HEIC, AVIF, MP4, and MOV files. The picture is not compressed
  again. Extras that some phones add, such as HDR brightness and the short video of a motion photo, go too. Files
  that were sent before, those that bots send, and the subtitles in which some drones write their route, stay
  as they are.
- Conversations with photos load much faster. The browser that sends a large photo also makes a small preview of it,
  and Conversations show that one in a place that is kept free for it. A click still opens the photo itself. Photos that
  were sent before, those that bots send, and moving pictures are shown as they are. The previews count toward the storage
  quota. Online backups of the upgraded database need the backup scripts of this version.

## [0.8.2-beta.1] - 2026-12-24

### Upgrade notes

- **Upgrade soon.** This release only fixes two problems with which someone could make the server stop answering for some
  seconds: a Member with a Note, or whoever has the address of a webhook.
- Follow the usual upgrade steps. Nothing else is needed: the database stays at schema 52 and the settings are the same,
  so you can also go back to 0.8.1-beta.1 by starting it.

### Fixed

- Merging the saved changes of a Note, and reading a webhook post in Slack's format, now take time that grows only with
  their size. Saves that merge a Note also have a limit of their own, a tenth of `NOTE_WRITE_RATE_LIMIT_*`.

## [0.8.1-beta.1] - 2026-12-24

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 46 to 52 (Migration 47: Link previews; Migration 48: Scheduled messages;
  Migration 49: Favorites; Migration 50: Voice messages; Migration 51: Polls; Migration 52: Slack import).
- **Check out the new release before you upgrade, as the upgrade steps say.** Older backup scripts don't know the
  pictures of Link previews. They can't take an online backup of the migrated database. They warn "Upgrade the backup
  scripts" and stop chat for each backup instead, or fail with `CONFAB_BACKUP_ONLINE_FALLBACK=fail`.
- With a proxy of your own instead of the shipped Caddy, let its `Permissions-Policy` header allow `microphone=(self)`, or
  Voice messages can't be recorded. The shipped `docker/Caddyfile` has it.

### Added

- **Link previews.** A Message with a link shows a card with the title, text, and picture of the page. The author can take it
  off. Off by default, because the server fetches the pages: set `LINK_PREVIEWS=true` and turn on the
  `compose.email.yaml` override. See ADR-0018.
- A web address in a Message is a link, also when it is typed or pasted as it is.
- **Scheduled messages.** The clock beside the message box sends your text at a time you choose, up to a year ahead, also
  while your app is closed. "Scheduled" in the sidebar lists what waits, where you can change it, send it now, or delete
  it. Nobody else sees it before. One that can't be sent, for example because you left the Channel, stays there with the
  reason. Text only: files can't be scheduled. See ADR-0019.
- **Favorites.** The star in the header of a Channel or direct message, or "Add to favorites" in its sidebar menu, keeps it
  in a "Favorites" section at the top of your sidebar, on all your devices. Nobody else can see it.
- **Voice messages.** The microphone button beside the message box records up to five minutes. You can listen before you send
  it. Recording needs HTTPS and your browser's permission.
- **Polls.** The chart button beside the message box asks a question with 2 to 10 choices, in a Channel or direct message.
  Everyone there sees who voted for what, and can change their vote until the author closes the Poll. A Poll can't be edited.
- **Slack import.** An Admin can bring the public Channels of a Slack export here, under "Import from Slack" in the Workspace
  settings, with their Threads, Reactions, dates, and formatting. The browser reads the ZIP file, so private Channels and
  direct messages in it never leave the Admin's computer. Nobody sees the import before the Admin publishes it. People are
  matched to Members by email address, and each imported Message says "From Slack". Files aren't copied: their links to Slack
  stay. An import can be removed until somebody has used one of its Channels. So far it was tested only
  with exports made for the tests, not with a real one, so look at an import before you publish it. See ADR-0020.
- Audio files have a player, with position and speed. Downloads can be read in parts (`Range`), which Safari needs to play them.

### Changed

- Lists such as Search, Pins, and Threads show the year of a Message that isn't from this year.
- A Conversation that shows its newest Message keeps showing it when a Reaction or a Link preview makes a Message taller.

### Fixed

- A Reminder in another year says the year.

## [0.8.0-beta.1] - 2026-12-23

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 38 to 46 (Migration 39: the Message a Task was made from; Migration 40: the Later list;
  Migration 41: Reminders; Migration 42: the newest Reply of each Thread, for the Threads view; Migration 43: read positions that can move
  back; Migration 44: Custom statuses; Migration 45: Quiet hours and pauses; Migration 46: Custom emoji).
- **Check out the new release before you upgrade, as the upgrade steps say.** Older backup scripts don't know the files of
  Custom emoji. They can't take an online backup of the migrated database. They warn "Upgrade the backup
  scripts" and stop chat for each backup instead, or fail with `CONFAB_BACKUP_ONLINE_FALLBACK=fail`.
- A tab that was open during the upgrade doesn't show others' changes to Tasks live until it is reloaded.
  It also can't mark as read what you marked unread since, and misses a new name or picture of someone who has a
  Custom status. It also keeps alerting during your Quiet hours and a pause, and leaves out Reactions with Custom emoji.

### Added

- **Make a Task from a Message.** "Create task" in the menu of any Message or Reply in a Channel fills in
  the title and description, and asks for the Project, Assignee, and due date. The Task links back to
  the Message.
- An open Task has its own address, so you can share a link to it.
- **Save a Message for later.** "Save for later" in the menu of any Message or Reply puts it on your Later list,
  in the sidebar. "Done" takes it off, with a moment to undo. The list holds up to 500 Messages. Only you can
  see it, and nobody is told. A deleted Message leaves the list. One in a Conversation you left
  is hidden, and shows again if you return.
- **Reminders.** "Remind me" in the menu of a Message, or on your Later list, alerts you about it in one hour, in
  three hours, tomorrow or next Monday at 9:00, or at a time you choose, up to a year ahead. The alert comes in the
  open app, and as a desktop or push notification if the device has those on, also from a muted Conversation. The
  sidebar counts the Reminders that are due until you deal with them.
- **Threads view.** "Threads" in the sidebar lists every Thread you started, replied in, or were mentioned in,
  the newest Reply first. A badge counts the ones with unread Replies, except in muted Conversations, and you can show
  only those. Opening one takes you to the first Reply you haven't read.
- **Mark unread.** "Mark unread" in the menu of someone else's Message or Reply makes it and everything after it
  unread again, on all your devices. It stays unread, also when new Messages arrive, until you open the
  Conversation or Thread again or send something there. A line shows where the new Messages start. For a Reply,
  you need to take part in the Thread. Nobody else sees it, and it sends no notification.
- **Custom status.** "Set a status" in your own menu shows an emoji, a text of up to 80 characters, or both beside
  your name for everyone in the Workspace. Pick a ready one, such as "In a meeting" or "On vacation", or write your
  own. It goes by itself in 30 minutes, in an hour, at the end of the day or week, or at a time you choose. Point at
  the emoji to read the text, or look in the DM or the list of Members. It doesn't change the green dot or hold back
  notifications.
- **Quiet hours and pausing.** "Pause notifications" in your own menu turns them off for 30 minutes, an hour, two hours,
  until tomorrow at 9:00, or until a time you choose, up to 31 days ahead. In the Notifications settings, Quiet hours do
  it every day, or on the days you pick. Both count on all your devices, for push and desktop notifications and the sound,
  also when someone mentions you. Messages wait as unread, and nothing is sent later. Your Reminders still arrive. A small
  bell by your name shows you that notifications are off, and you can turn them on again at any time. Nobody else sees it.
- **Custom emoji.** Any Member can add a picture with a name, such as `:party_parrot:`, and everyone in the Workspace can
  react with it or write it in a Message. Type `:` and two letters for suggestions. The emoji picker shows them and finds
  them by name. "Custom emoji" in your own menu lists them all, with who added each. Choose,
  drop, or paste a PNG, JPEG, WebP, or GIF. Whoever added one, or an Admin, can remove it, and its name shows in place
  of the picture. Moving ones stand still if your device asks for less motion. Bots can use them too.
- **A Message of one to three emoji and nothing else** shows them larger.

### Changed

- **Opening a Conversation does less work** for people who take part in very many Threads.
- **Everyone is back sooner after a restart.** In a test with 2,000 people connected, reconnecting them all took
  2 seconds in place of 35. When many people come and go at once, the green dots may change up to a quarter of a
  second later.

### Fixed

- The list that suggests people after `@` no longer selects whoever happens to be under a resting mouse, so Enter
  chooses the best match.
- A name or Task title with a control character in it, which no keyboard types, is refused with a clear message.
  Projects, Tasks, Whiteboards, and Notes answered some of these with a server error and stored others.
- The server refuses a profile picture of more than 1024 pixels a side. A small file can claim to be a picture
  that needs gigabytes of memory to draw, for everyone who sees it. The app always made pictures smaller, so this was only possible without it.
  One that was stored before stays until its owner changes or removes it.

## [0.7.0-beta.1] - 2026-12-23

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 35 to 38 (Migration 36: a table for webhooks; Migration 37: a table for bots; Migration 38: what
  each bot reads). An earlier image refuses the
  migrated data. A rollback restores the snapshot from before the upgrade, without anything written since.
- **If you use a Caddyfile of your own, or a CDN**, keep paths under `/api/hooks/` out of its logs. They hold
  the secrets of webhooks. The Caddyfile that comes with Confab masks them.

### Added

- **Incoming webhooks.** Any member of a Channel can make a secret address that lets a script or another
  tool post there, under "Webhooks" in the Channel's "…" menu, or on the Members screen on a phone. What it
  posts is labeled "Webhook", and any member can delete it. A webhook can't read anything or alert people
  with `@`, and stops when the Member who made its address leaves the Channel. The address is shown once
  and works like a password: anyone who has it can post.
- **Webhooks understand GitHub and Slack's format.** Paste a webhook's address into a GitHub repository's
  webhook settings to see pushes, pull requests, reviews, issues, comments, releases, and failed Actions
  runs. Tools that can post to Slack, such as Grafana, Alertmanager, and Uptime Kuma, take the address in
  place of Slack's. Colors, buttons, and images are left out.
- **Bots that post.** Any Member can make a bot in their profile, under "Bots", and give its key to a script.
  Add it to a Channel like a person, `#general` included, and the script can post, reply in Threads, and
  react there. Everything it writes is labeled "Bot", and any member can delete it. A bot is in a Channel
  only while its maker is, stops when its maker is deactivated, and needs a new key when its maker's
  password changes. Admins see every bot and can stop it.
- **Bots that listen.** A bot's program can ask for new Messages and wait for them, so it can answer. A new
  bot reads only Messages that mention it, and the Threads it takes part in. Its maker can let it read every
  Message in its Channels, under "Bots" in their profile. The Members list says which. A bot that was off
  gets what it missed.
- **An example AI assistant, and a guide to writing bots.** `examples/ai-assistant.mjs` answers when somebody
  mentions it, with your own key for the Claude API. [docs/bots.md](docs/bots.md) says how to run it, and
  has a twelve-line bot to start from. Confab itself never contacts an AI company.

## [0.6.0-beta.1] - 2026-12-23

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 32 to 35 (Migration 33: columns for `@channel` and `@here`; Migration 34: old
  names of Channels, and whether they are archived; Migration 35: tables for group DMs). An earlier
  image refuses the migrated data. A rollback restores the snapshot from before the upgrade, without
  anything written since.
- **Reload Confab in every open tab and app after the upgrade.** One that still runs the old version shows
  "Something went wrong" once its Member is in a group DM. Reloading fixes it; nothing is lost.

### Added

- **Drafts.** Text that was not sent stays in each Conversation and each Thread, also after a reload. A
  pencil in the sidebar shows where one is waiting. Drafts are kept only on the device, in the copy that
  signing out wipes, so they don't follow a Member to another device. Files that were attached but not
  sent are not kept.
- **Bullet and numbered lists in Messages.** Lines that start with `-`, `*`, or `1.` show as lists, and
  can be nested. Shift+Enter, or Enter on a phone, starts the next item. The formatting bar has a button
  for each kind. Older Messages with such lines show as lists too.
- **`@channel` and `@here`.** In a Channel, `@channel` (or `@everyone`) alerts every member, and `@here`
  alerts the members who have Confab open. Both count as a Mention, and a muted Channel stays silent. With
  six or more members in the Channel, Confab asks first and says how many people it alerts. They don't
  work in Threads or DMs, and adding one while editing alerts nobody. New Members can't take `channel`,
  `here`, or `everyone` as a Handle; a Member who has one keeps it.
- **Renaming Channels.** Any member can rename a Channel, from the "…" button beside its name, the
  sidebar's menu, or the Members screen on a phone. The new name shows for everyone at once, and people
  who have it open stay where they are. Links with an old name keep working until another Channel takes
  that name; Confab remembers the last 20 names of a Channel. `#general` can't be renamed.
- **Archiving Channels.** Any member can archive a Channel. It becomes read-only, leaves the sidebar, and
  moves to an "Archived" list on the Channels page, where any member can restore it. It can still be read
  and searched, keeps its name, and nothing in it is lost. People can still delete their own Messages, and
  Admins those in public Channels. `#general` can't be archived.
- **Group DMs.** "New direct message" takes up to eight people, so up to nine can share a DM. The same
  people always get the same group. It is named after them, and every Message alerts the others, as in a
  DM; each can mute it. Who is in a group never changes: to talk with someone else too, start a new
  group, which doesn't show the old Messages. Nobody outside a group can see it or learn that it exists,
  Admins included.

### Fixed

- On a computer, the cursor stays in the message box after you send, in Conversations and Threads, so the
  next Message can be typed at once.

## [0.5.0-beta.1] - 2026-12-22

### Upgrade notes

- **Take and check a backup first. You can't go back by starting the older version.** The database
  migrates from schema 29 to 32 (Migration 30: browser and system names for each session, and the
  90-day limit; Migration 31: whether a session may keep Messages on the device; Migration 32:
  two-factor sign-in, off for everyone). An earlier image refuses the migrated data. A rollback
  restores the snapshot from before the upgrade, without anything written since.
- **With email on, Admins no longer see password reset links.** The link goes only to the Member's
  address. If a Member has lost their mailbox, the operator has to help them.
- **With email off, an Admin still sees the reset links they make** and could use one to read a Member's
  private Channels and DMs. To close that, turn email on. Two-factor sign-in also stops it for each
  Member who turns it on.
- A reset link that an Admin made before the upgrade keeps working for up to 7 days. The Member now sees
  a warning about it, and the Member or an Admin can cancel it.
- **Everyone now signs in again at least every 90 days.** The upgrade ends every session that began more
  than 90 days ago, even one in use. Those Members have to sign in again, and their push notifications
  stop until they do. Tell them before you upgrade.
- **Copy Caddy's certificates once, before `docker compose up -d`.** Caddy no longer runs as root, so it
  keeps its certificates in a new volume, `confab_proxy-data`. The command is in
  `docs/deployment.md`, "Upgrade steps", step 2. If you skip it, Caddy gets new certificates by
  itself, which counts toward the certificate authority's rate limit. The old volumes stay as they
  were, for going back or restoring an older snapshot.
- `docker/Caddyfile` must be readable by everyone (mode `0644`), because Caddy no longer reads it as
  root.
- workerd may now use at most 2 GiB of memory and Caddy 1 GiB. That suits about 2,000 connected
  Members. For more, set `CONFAB_WORKERD_MEMORY` (and `CONFAB_CADDY_MEMORY`) in `env/production.env`.
- **Backups now contain the authenticator keys** of Members who use two-factor sign-in. Someone with a
  backup could make their codes, though not their passwords. Keep the server's clock right (NTP), or
  codes are refused.
- Snapshots taken before this release still restore. They bring back their own `compose.yaml`, with
  Caddy as root and no limits, and the restore says so: put this release's `compose.yaml` back
  afterwards and run `docker compose up -d`.
- **Browsers now keep recent Messages on the device**, private Channels and DMs included, so that Confab
  opens at once. Tell Members who share a computer to choose "Don't keep Messages on this device" when
  they sign in. Sessions from before the upgrade keep a copy; sign out and in again to choose.

### Security

- With email on, a password reset that an Admin starts is emailed only to the Member and never shown to
  the Admin, even when sending fails. Before, an Admin could use the link to take over the account and
  read its private Channels and DMs.
- Caddy runs without root and with no Linux capabilities. Both production containers have memory and
  process limits. A restore refuses a snapshot that drops any of these settings.
- The Node, workerd, and Caddy images are pinned by digest as well as version, and Dependabot proposes
  updates. The backup helper images are pinned the same way.

### Added

- **Two-factor sign-in.** A Member can turn it on in their profile, on the **Password** tab. Signing in
  then also needs a code from an authenticator app, or one of ten recovery codes. No password reset and
  no Admin gets past it. Their other devices are told when it is turned on or off, and when a recovery
  code is used. `TWO_FACTOR_CODE_RATE_LIMIT_MAX` (10) and `TWO_FACTOR_CODE_RATE_LIMIT_WINDOW_SECONDS`
  (3600) limit wrong codes.
- Whoever runs the server can turn it off for a Member who lost the app and the recovery codes: set
  `TURN_OFF_TWO_FACTOR_FOR` to their Handle and restart (`docs/deployment.md`, "Turning off someone's
  two-factor sign-in"). It works once.
- **Confab opens at once.** It shows the sidebar and the newest Messages from a copy on the device, then
  updates them in place when the server answers. The copy holds at most 50 Messages of each of the 30
  Conversations opened last. Signing out wipes it, and `docs/security-model.md` has all the limits.
- Opening Confab and switching between Conversations take much less work, which shows most on a phone.
- The sign-in page offers **Don't keep Messages on this device**, for a shared computer.
- When the server can't be reached, Confab opens anyway, says "Not connected", and shows what the device
  has. Nothing can be sent until the server is back; then Confab updates by itself. Signing out works
  without a connection too.
- When an Admin makes a password reset link for a Member, every device where that Member is signed in
  shows who made it and when, until it is used, cancelled, or expired. The Member can cancel it there.
  `ADMIN_RESET_CANCEL_RATE_LIMIT_MAX` (20) and `ADMIN_RESET_CANCEL_RATE_LIMIT_WINDOW_SECONDS` (900)
  limit how often a Member can try.
- Admins can cancel a pending password reset link on the Members screen.
- **Where you're signed in**: the profile has a **Devices** tab that lists each browser a Member is signed
  in with, when they signed in there, and when it was last used, with a button to sign it out. That ends
  it at once, closes its connections, and stops its push notifications. Confab stores only the names of
  the browser and system for this, and no IP address. A device that signed in before the upgrade shows
  as "Unknown device" until it is next used. `SESSION_END_RATE_LIMIT_MAX` and
  `SESSION_END_RATE_LIMIT_WINDOW_SECONDS` limit how often a Member can do it.
- The Account menu (**You** on a phone) has a **Notifications** item, which opens the push and other
  alert settings directly.
- For contributors: `pnpm check:speed` times opening, switching, sending, and typing in a browser. It
  runs on every pull request and fails one that makes them slower (`docs/performance.md`).
- Every request that changes something, except signing out, now has a rate limit. New per-Member
  settings, each with `_WINDOW_SECONDS` (60) beside `_MAX`: `CHANNEL_MEMBERSHIP_RATE_LIMIT_*` (60:
  joining, leaving, and adding or removing a member), `READ_MARK_RATE_LIMIT_*` (1200),
  `NOTIFICATION_PREFERENCE_RATE_LIMIT_*` (60), `MESSAGE_DELETE_RATE_LIMIT_*` (60), and
  `PUSH_SUBSCRIPTION_RATE_LIMIT_*` (60). Removing an Avatar counts against `AVATAR_UPLOAD_RATE_LIMIT_*`.
  Normal use does not reach them; a script that adds many members to Channels may need a higher
  `CHANNEL_MEMBERSHIP_RATE_LIMIT_MAX`.

### Changed

- Opening Confab takes one request instead of a chain of four, so Messages show sooner after a reload or
  a sign-in, above all on a slow connection. Tabs from before the upgrade keep working.
- Going back to a Conversation opened earlier in the same tab shows it at once, where you left it, with
  what happened meanwhile already in it. It no longer waits for the server. The last 30 opened
  Conversations are kept in the tab's memory until you sign out, reload, or lose access to them.
- A session ends 90 days after sign-in, however often it is used. It still ends after 30 days without
  use. Changing the password does not start the 90 days again.

### Fixed

- A Message, a password reset warning, or any other change that arrives just after Confab was opened, before
  its live connection is up, no longer stays hidden until the next reload or reconnect.
- Switching between a Channel's Notes, Projects, and Whiteboards no longer flashes "Loading…". The
  lists stay loaded and live while the Channel is open.
- In the Home Screen app on an iPhone, the message box, tab bar, menus, and dialogs no longer run into
  the rounded corners at the bottom of the display.
- Opening the on-screen keyboard right after the message list moved no longer hides the newest Messages.

## [0.4.0-beta.1] - 2026-12-22

### Upgrade notes

- **Recreate Caddy** after you update the checkout: `docker compose up -d --force-recreate`.
  `docker/Caddyfile` now answers 404 for `/api/internal/*` and for any request target that is
  not a well-formed path (an empty, `.` or `..` segment, a segment that starts with `..`, an encoded
  dot, slash or backslash, or an opaque target such as `x:http://localhost/...`); no path of the app
  is one. A running Caddy keeps the old file. If you use your own proxy or Caddyfile, make sure
  it sets `X-Confab-Client-Ip` on every request it forwards, and add the same rules; a path rule
  alone can be got around (`docs/deployment.md`, "Backup status for Admins").
- **Install the updated `deploy/systemd/confab-backup.service`** (or set `TimeoutStopSec=150s`): with
  a status token a stopped run may need 135 seconds, more than the old `2min`. A run warns when the
  installed value is too short.
- `status.json` is now version 2. The scripts read a version 1 file and keep its history. A release
  before this one cannot read version 2 and starts a new history.
- **Take and check a backup first.** The database migrates from schema 25 to 29 at the first start
  (Migrations 26 to 29: push notifications, charts, backup status, Notes). They add tables and one
  column. An earlier image refuses the migrated data, so a rollback restores the pre-upgrade
  snapshot.
- Ask Members to reload tabs that were open during the upgrade.
- Backup status for Admins and push notifications are off until you set them up
  (`docs/deployment.md`, "Backup status for Admins" and "Push notifications in production").
- workerd is now `1.20261217.1`. A snapshot taken before this upgrade restores with the image it
  records, so keep that image; `--allow-image-mismatch` does not accept a different workerd version.

### Added

- Backup status for Admins. The Workspace settings page has a **Backups** section: the last success,
  snapshot id, size and last attempt of the local snapshot and of each destination, the last
  verification and restore drill, failures in plain words, a warning when the last local success is
  older than 36 hours or dated in the future, a note when a run had to stop chat, and a note when
  backups are kept on this server only. An open page refreshes itself. With
  `CONFAB_BACKUP_STATUS_TOKEN_FILE` in `env/backup.env` and `BACKUP_STATUS_TOKEN_SHA256` in
  `production.env`, each backup run and restore drill posts its status to `workerd` over the
  private network, from a throwaway container with a read-only filesystem and no capabilities. A
  failed post never fails the run, and a restore drill's post never hides what a later run reported.
  The internal route answers every refusal with the unknown route's
  404, Caddy refuses its path from outside, and the Worker refuses whatever came through Caddy.
  `pnpm backup:status` prints `status.json`.
- `status.json` records problems that belong to a whole run (`run.problems`: `ping_url_invalid`,
  `settings_invalid`), which before were only in the journal. A destination the latest run did not
  attempt is shown as such. The file holds at most 16 destinations.
- `status.json` has `local.savedSnapshot`: the snapshot a run saved before a later step failed, with
  its own time. `local.snapshotId` and `local.bytes` now always belong to `local.lastSuccessAt`;
  version 1 could put tonight's id beside an earlier night's time. **A monitor that reads
  `local.snapshotId` after a failed run must read `savedSnapshot`.**
- Color themes. The Account menu offers Catppuccin, Dracula, Gruvbox, Nord, Atom One, Rosé Pine,
  Solarized, and Tokyo Night beside Confab's own colors. Each has a light and a dark version, picked
  by the System, Light, or Dark setting, and covers Projects, charts, and whiteboards. The choice
  is kept in the browser, like that setting.
- Charts in Projects. A Project has a Charts view beside its table and board, with column, bar,
  donut, and progress charts of its Tasks. Any Channel member can add, change, and delete charts, and
  everyone sees the same ones live. Charts group Tasks by status, assignee, priority, or due date.
  Every Project, existing ones too, starts with three. Migration 27 adds a `charts` column to
  `projects`. Reload tabs that were open during the upgrade, because an old tab does not understand
  the new Project events.
- Push notifications. Confab can be added to a phone's home screen and notifies the phone, or a
  computer, while it is closed. Each Member turns it on per device under Your profile,
  Notifications. The rules are those of the existing alerts: the Conversation's notification
  preference decides, and a Message already read elsewhere sends nothing. Off by default: set
  `PUSH_NOTIFICATIONS=true` and turn on the `compose.email.yaml` override, which gives workerd a
  route out. `PUSH_EXTRA_HOSTS` accepts a self-hosted push service. Migration 26 adds the
  `push_server_key` and `push_subscriptions` tables. See ADR 0011.
- Notes in Channels. Every Channel has a Notes tab with shared pages: headings, bulleted, numbered,
  and to-do lists, quotes, code, and links, with a `/` menu and Markdown shortcuts. Members can write
  in the same paragraph at the same time, and writing done during a lost connection is saved when it
  returns. Access follows the Channel, as for Projects. Images, tables, other Members' cursors,
  version history, and Search over Notes are not supported. New settings:
  `NOTE_WRITE_RATE_LIMIT_MAX` (300) and `NOTE_WRITE_RATE_LIMIT_WINDOW_SECONDS` (60).
- Phone, foldable, and tablet support. The web app is laid out for every page size from 360 px wide,
  including iPhone Duo closed, open, and on its side, and iPad. Phones get one header bar instead of
  two and a one-row composer that stays above the keyboard. The Channels and direct messages are a
  Home screen of their own, with Home, Mentions, Search, and You in a bar at the bottom and a back
  arrow on everything opened from there. Menus open as sheets at the bottom. An open Whiteboard
  fills the screen. An open Project has one bar, its board shows one column at a time with a Move
  button on each card, and its table is a list. New Projects, Whiteboards, and Tasks have an Add or
  Create button, because the Done button of a phone's keyboard does not submit. Threads, Pins,
  Members, and Tasks fill the screen. Touch screens get larger targets, a Message actions button in
  place of the hover bar (press and hold still works), and board cards that move after a short
  press. With an on-screen keyboard, Enter starts a new line and Send sends. Up to 1060 px wide,
  "Set topic" and "Leave Channel" move from the Channel header to the Members pane.

### Fixed

- Someone just added to a Channel was not offered for an `@mention` until a reload. The header, the
  Members panel, mention suggestions, the Assignee picker, and the option to delete Channel content
  now read one member list, so adding or removing a Member changes all of them at once.
- An open Channel kept showing its old members when someone else added or removed a Member, when
  someone joined, left, or accepted an Invite, or when a Member was deactivated or reactivated. Every
  Channel member's open tab now updates by itself, through a new `channel-members.updated` event that
  names only the Channel and reaches only its members.
- A pinned Message edited while the Pins were loading showed its old text in the Pins panel until the
  Pins loaded again.
- Whiteboards could lose the last part of an edit, and a deleted shape could come back. A change made
  while a save was under way counted as saved without having been sent, so other Members kept the
  older shape, and the unsent copy could later win over a deletion. Shapes that two Members drew at
  the same moment were also saved again by every open editor.
- Ctrl-C during a restore, just as a Docker command started, could end that command before Docker
  ran and roll a good restore back. The command now runs, and the Ctrl-C is reported as before.

### Security

- An uploaded file can no longer be loaded as a script. Attachments share the app's origin, so the
  Content-Security-Policy alone would have let one run if a page ever had an HTML injection. No such
  injection is known.
- Newer `nanoid` and `lodash-es` under Excalidraw, which pins versions with published advisories.

## [0.3.0-beta.1] - 2026-12-21

### Added

- Published images and a shorter install. `compose.yaml` now names a ready-made image for each
  release, `ghcr.io/dustypolk/confab:<version>` for amd64 and arm64, so a server no longer builds
  Confab, and `scripts/setup.sh <domain> <email>` writes the configuration. The install is a clone,
  that script, and `docker compose up -d`; `scripts/setup.sh localhost` sets up a trial on one
  computer. Pushing a version tag builds and publishes the image and the GitHub release
  (`.github/workflows/release.yml`), after `scripts/release.mjs` has checked that every stated
  version matches and that the release has upgrade notes. See ADR 0010.
- Projects in Channels. Every Channel has a Projects tab where its members create Projects made of
  Tasks, shown as a table or as a board with one column per status. A Task has a title, description,
  status, priority, assignee, and due date. Changes appear live for the other members. Access
  follows the Channel, so Projects in a private Channel are invisible to everyone outside it, Admins
  included. DMs have no Projects. Migration 24 adds the `projects` and `tasks` tables. New settings:
  `PROJECT_WRITE_RATE_LIMIT_MAX` (120) and `PROJECT_WRITE_RATE_LIMIT_WINDOW_SECONDS` (60).

- Whiteboards in Channels. Every Channel has a Whiteboards tab where its members draw together in the
  Excalidraw editor: shapes, arrows, freehand, text, frames, and Mermaid diagrams, with PNG, SVG, and
  `.excalidraw` export. Changes appear live and per shape, and a drawing made during a lost
  connection is saved when it returns. Access follows the Channel, as for Projects. Images, embedded
  web pages, and other Members' cursors are not supported. Migration 25 adds the `whiteboards` and
  `whiteboard_elements` tables. New settings: `WHITEBOARD_WRITE_RATE_LIMIT_MAX` (300) and
  `WHITEBOARD_WRITE_RATE_LIMIT_WINDOW_SECONDS` (60). The Content-Security-Policy now allows `data:`
  images, which the editor uses for its cursors and icons. If you run your own copy of
  `docker/Caddyfile`, update its policy to match.

- Online backups. `scripts/backup.mjs` now takes the nightly snapshot while chat keeps running: a
  short-lived helper container with no network and no capabilities copies each Workspace database
  with `VACUUM INTO` and then the files the copy's `r2_object_references` lists, checks
  `integrity_check` and `foreign_key_check`, and refuses the snapshot if a required file is missing,
  if the copy outlasted the R2 delete grace or its budget, or if `workerd` restarted meanwhile. The
  snapshot restores with the unchanged restore. When an online snapshot cannot be proven safe the same
  run falls back to the stop-and-copy method and records why in `status.json`
  (`local.onlineFallback`, with the new codes `online_impossible`, `online_budget_exceeded`,
  `reference_missing`, and `online_check_failed`). Settings: `CONFAB_BACKUP_MODE` (`online`, the
  default, or `quiesced`), `CONFAB_BACKUP_ONLINE_FALLBACK` (`quiesced`, the default, or `fail`),
  `CONFAB_BACKUP_ONLINE_BUDGET_SECONDS` (3600), `CONFAB_SNAPSHOT_HELPER_IMAGE`, and
  `node scripts/backup.mjs --mode quiesced`. Snapshot manifests are now version 2, with a `capture`
  record in place of `quiescence`; version 1 manifests still read and restore. `pnpm test:backup-online`
  (a CI job) takes snapshots under a continuous writer and restores each. See ADR 0009 and
  `docs/deployment.md`, "Online backups".

- The database now offers two views for the online backup that comes next: `backup_contract` (the
  contract version and the R2 delete grace in seconds) and `r2_object_references` (every R2 object
  that an Attachment, a User Avatar, or a pending Avatar upload refers to, and whether a snapshot
  must hold it: 1 when the file exists). A test uploads every kind of object and compares the view
  with a listing of the bucket, and another fails if a new column whose name ends in `object_key`
  is left out of the view. `ATTACHMENT_R2_DELETE_GRACE_SECONDS` (default 21600, at most 604800,
  7 days; another value is logged as a warning and the default is used) sets the delete grace. See ADR 0005 and
  `docs/deployment.md`, "Deleted files stay on disk for 6 hours".
- Deactivating a Member, from the Members page or its context menu, asks for confirmation first and
  says that the Member loses every private Channel seat and that reactivating does not restore it.
  Reactivating stays one click.
- Backup destinations. List destinations in `env/backup.env` (`CONFAB_DESTINATIONS` and
  `CONFAB_DEST_<ID>_*`) and the nightly backup uploads each committed snapshot, encrypted by
  restic, to an S3-compatible bucket, Backblaze B2, Azure, Google Cloud Storage, a restic REST
  server, or a local path. The upload is checked (the listing against the manifest, then a share
  of the data read back), and each destination has its own retention. restic runs in a pinned
  container (restic 0.20.0, by digest) on Docker's default bridge, never a Compose network, and
  the chat server gets no route out and no bucket key. Create a repository with
  `pnpm backup:init-destination <ID>`. A destination that fails never stops the others and never
  touches the local snapshot; the run exits non-zero with a failure code. A wrong destination
  setting or secret file, or a malformed `CONFAB_BACKUP_PING_URL`, never stops the local snapshot
  either: one destination's own problem skips only that destination (`config_invalid`), a problem
  that belongs to no one destination skips them all, and the run exits non-zero after the
  snapshot. The password and keys
  are never in a log, an argument, or `status.json`. The backup also writes
  `<CONFAB_BACKUP_DIR>/status.json` and can ping `CONFAB_BACKUP_PING_URL`. A deployment with no
  destinations behaves as before. See ADR 0009 and `docs/deployment.md`, "Backup destinations".
  - Each destination has one time budget for all its steps, `CONFAB_DEST_<ID>_BUDGET_MINUTES`
    (default 60). A destination that runs out fails with `budget_exceeded`.
  - SIGINT, SIGTERM, SIGHUP, or SIGQUIT (`systemctl stop`, the unit's start timeout, Ctrl-C, or a
    dropped SSH session) stops the run cleanly, also while `workerd` is stopped for the copy.
    `workerd` is restarted, the restic container is removed, `status.json` records `interrupted`,
    the backup lock is released, the `/fail` ping is sent, and the exit status is 128 plus the
    signal number. A closed terminal or pipe no longer ends a run. The lock-held message says what
    to check before removing a lock that a SIGKILL left behind.
  - The local snapshots are pruned before the uploads start.
  - Google Cloud Storage takes a service-account key in
    `CONFAB_DEST_<ID>_GOOGLE_CREDENTIALS_FILE`.
  - A `rest:http://` repository with credentials must be on a loopback or private address.
  - Init refuses a repository that holds another install's snapshots unless given
    `--allow-other-install`. It keeps a new password file once `restic init` has started.
- Restore from a destination. `node scripts/restore.mjs --from <ID> --list` shows what a
  destination holds, and `--from <ID> --snapshot nightly-YYYY-MM-DD` downloads that snapshot and
  restores it: the manifest is read first and checked, the disk space and the file listing are
  checked before the download, and the staged copy goes through the same checks as a local
  snapshot before anything live changes. It works on a host with no stack and no local snapshots,
  needs only that destination's settings (another destination's typo does not stop it), and stops
  cleanly on SIGINT, SIGTERM, SIGHUP, and SIGQUIT. Weekly ids are never in a destination, and say
  so. See `docs/deployment.md`, "Restore from a destination".
  - A manifest string holding a control character (C0, DEL, C1, a line or paragraph separator, or
    an unpaired surrogate) is refused, and the identifiers a restore prints or passes to Docker
    must have the form the backup writes. Paths, branch names, and package.json values are kept as
    the backup found them, so a ZWNJ in an env file path or an emoji in a branch name still
    restores. Every line the restore, the drill, and `--list` print writes control, bidi, and
    invisible characters as `\u` escapes.
  - Under sudo, restic cannot give restored files their recorded owner and reports each one. A
    download whose only errors are those is accepted, so a root restore or drill no longer fails with
    `download_failed`. Listing and downloading take no repository lock.
  - A download that writes more than the manifest declares (plus two allocation units a file and
    16,384 more, the unit measured in the staging directory so ext4 bigalloc clusters count) is
    stopped and refused.
  - Every data helper has a real timeout (a named container, killed and removed on timeout); a swap
    that fails or times out is followed by the data rollback, never reported as success. A
    Ctrl-C during the live part is answered with one line at once.
  - A failed restore on a host with no `workerd` removes only the containers, networks and volumes
    it created, and starts again a Caddy that ran before. Leftover data helpers are removed only
    when they hold this install's data.
- `pnpm backup:verify -- --destination <ID>`, the restore drill: downloads the newest snapshot in a
  destination, runs it through the restore's checks without changing anything live, and records
  its outcome under `drills` in `status.json`: when it ran, whether it passed, the failure code,
  and when it last passed. `lastVerifiedAt` stays the nightly read-back's. `confab-backup-verify.timer`
  runs it weekly on Sundays at 05:00. The backup always wins: a backup or restore that needs the lock
  asks a running drill to give way and waits up to 5 minutes; the drill stops, records nothing, and
  exits 75, which the unit does not count as a failure. It gives way during the restic image pull
  too, and a stop signal ends its checksum pass after the current file. A drill killed with
  SIGKILL (or a power loss) no longer stops the nightly: the lock records the holder's boot id and
  process start time, and the next backup, restore or drill takes over a drill's lock once the
  drill is proven gone. Runs that take it over at the same moment go one at a time, and a lock a
  live run holds is never moved or removed. See `docs/deployment.md`, "Restore drill", for what it does and does not
  prove.
- After an interrupted restore, `node scripts/restore.mjs --roll-back-to-safety-copy` puts the data
  from before it back, wherever the restore stopped, and `--discard-safety-copy` keeps the restore's
  data once it had been copied in completely. The restore records each phase in
  `/data/.confab-restore-phase` before it starts it, so both commands know whether `/data` and the
  safety copy each hold all or part of the data. A crash at any step of the restore, the roll-back or
  the clean-up can be recovered without losing data, and every step can run again. A command that
  could lose data refuses and changes nothing; both refuse a safety copy left by an older version,
  which recorded no phase (`docs/deployment.md` says what to do by hand). A roll-back goes on when
  `workerd` does not stop cleanly, and starts it again if it was running; if only that start
  fails, the error says the data is back, and running the command again starts `workerd`. When
  `/data` is incomplete (the restore stopped while moving the data aside, copying the snapshot in,
  or rolling back) and `workerd` runs, or was started after the restore stopped, the roll-back
  refuses and changes nothing, because chat may have written to that data; `docs/deployment.md`
  says how to keep a copy first, then roll back with `--discard-writes-to-incomplete-data`. Neither
  command stops halfway on a signal. Until the operator chooses, a restore refuses before changing
  anything, and the nightly backup still commits and uploads a snapshot of `/data` without the
  restore's directories but exits non-zero with the new failure code `safety_copy_pending`; when
  `/data` is incomplete, it commits nothing, and it never advises starting a stopped `workerd` on
  data that is or may be incomplete, an older version's safety copy included. A restore skips those directories in an older snapshot.
- A restore checks, before it changes anything, that the snapshot fits beside the current data
  (which stays until the restore is verified) in the file system that holds `/data`, and refuses
  with both figures when it does not; `--skip-free-space-check` skips the check when you are sure
  the snapshot fits. A copy that still runs out of space is rolled back: the rollback deletes the
  incomplete copy of the snapshot first, so it needs no free space, then puts the previous data
  back and starts chat on it. A rollback that cannot finish never starts chat: it says what
  `/data` holds, why it stopped (for a full disk, how much room is left) and what to run, and
  records in the backup directory that it left chat stopped. Once space is freed,
  `--roll-back-to-safety-copy` then puts the previous data back and brings the stack up again from
  the previous configuration, waiting for health, as the rollback would have.
- `pnpm test:backup-remote`, a Docker-backed test of the destinations against a pinned S3 test
  server and a local path, with a CI job. `pnpm test:backup-restore` also restores from a
  destination on a host with no stack, and refuses hostile and damaged snapshots. It now runs in CI
  too.

### Changed

- The web app has a new look. The far-left icon rail is gone, because every link in it was already in
  the sidebar; the Account menu and theme button now sit at the bottom of the sidebar, and the top bar
  shows only on phones. Search, Mentions, the Channel directory, and the Admin pages are flat lists
  instead of bordered cards. The indigo palette is replaced by petrol and neutral grays, with brick for
  unread Mentions, and initials Avatars use quieter colors. The sidebar now follows the light or dark
  theme. Shortcut hints name the keys on the reader's keyboard (`Ctrl+K` on Windows and Linux). Text is
  set in Instrument Sans (SIL Open Font License), which is bundled and served from the deployment, so
  there is still no request to a third party.
- A file's bytes now leave `r2/` 6 hours after the last reference to them is removed (a deleted
  Message, an expired or abandoned upload, a replaced or removed Avatar), not at once. Downloads
  stop at once. Every deletion goes through one queue in the database: a file that is referenced
  again during the wait (after a restore or a hand edit) is kept, an alarm deletes at most 100
  files, and a file that fails to delete is retried after a growing delay (up to an hour) without
  holding up the others. Nobody can download a file during its wait, and a backup taken then holds
  it. The Worker no longer deletes an object itself when it cannot reach the Workspace after a
  failed upload; the pending upload expires and is queued then.
- The Workspace storage quota now counts files waiting to be deleted as well as referenced ones, so
  deleting files frees quota only when their 6 hours end. An upload refused for the quota gets a
  `507` that says so, and the `workerd` log gets a `warn` line with the referenced bytes, the bytes
  waiting to be deleted, the quota, and when the next file is deleted.
- A Message can claim an Attachment only once its upload has finished: `POST /api/attachments`
  records that the bytes are stored before it answers `201`, and a send naming an Attachment still
  uploading gets `422` ("have not finished uploading"). The app never sends before the `201`.
- A `.restore-previous-config-*` directory that a crashed restore or a failed roll-back left in the
  backup directory (it holds the old configuration files and their secrets) is now named in a
  warning at the start of every restore and every nightly backup, and a restore that succeeds
  removes the ones older than a day.
- Deactivating a Member now also removes them from every private Channel, in the same step.
  Reactivating them restores `#general` only, as before: members of a private Channel must add
  them again, so a reactivated Member no longer reads private Messages posted while they were
  away. Public Channel memberships and DMs stay. DMs cannot be left, so a reactivated Member can
  read their DM history again; new Messages cannot be posted to a DM while one participant is
  deactivated. If the deactivated Member was the last member of a private Channel, that Channel
  is left with no members, as when its last member leaves, and nobody can open it again. The
  Admin Members page says this above the member list.
- The Members panel of a private Channel now says that any member can remove any other member,
  including whoever created the Channel, that removals are not announced, and that a removed Member
  comes back only if a member adds them again.
- `confab-backup.service` now allows 4 hours (`TimeoutStartSec=4h`, was 2h) and sets
  `TimeoutStopSec=2min`. `TimeoutStartSec` must cover 88 minutes (at the default copy timeout,
  grace period, health wait, and the wait for a restore drill to give way) plus every destination's budget; `docs/deployment.md`,
  "Scheduling", has the formula. A run under systemd warns, naming the numbers, when it does not.
- The backup warns, naming the numbers, when `TimeoutStopSec` is shorter than the longest exit path
  (a stop that lands while `workerd` is stopping: its grace period, the restart, the health wait,
  and the ping), and flags every `CONFAB_DEST_` variable that is not a destination setting, a
  lowercase ID or a mistyped setting name included. The ping paragraph no longer claims a ping
  for a signal that arrives before the lock.
- A backup whose `workerd` stop is cut short (for example by `systemctl stop`) now waits for
  `workerd` to finish stopping before it starts it again, and checks health afterwards. Before,
  `workerd` could be left stopped.
- A backup or restore command that a signal ends (for example a `docker cp` killed with the
  backup's process group) now counts as failed. Before, it counted as successful, so a partial copy
  could pass as complete.

### Upgrade notes

- The app image is now called `ghcr.io/dustypolk/confab:<version>` instead of `confab:production`, and
  `docker compose up -d` downloads it instead of building it. Your data, volumes, and
  `env/production.env` stay as they are. Keep the old `confab:production` image until you are sure you
  will not roll back: a snapshot taken before the upgrade restores with that image. If you run your
  own changes, keep using `docker compose up -d --build`.
- Migration 23 adds two views, two small tables, columns, an index and triggers on the queues of
  files waiting to be deleted, and a `stored` column on Attachments. It rewrites no large table: it
  took 16 ms on a 750 MB database with 1,000,000 Messages and 100,000 queued deletions (measured
  before the quota and `stored` changes, which add no table rewrite). Files that were already
  queued are deleted 6 hours after they were queued, not 6 hours after the upgrade, and count 0
  bytes toward the quota. After the upgrade, files you delete stay on disk for up to 6 hours and
  count toward the storage quota until then, so a Workspace near its quota can have uploads refused
  for up to 6 hours after deletions. Uploads still pending at the upgrade (sent to the server but
  not yet attached to a Message) cannot be attached: upload them again. An earlier image refuses the migrated data directory, so a
  rollback restores the pre-upgrade snapshot.
- Migration 22 removes Members who are already deactivated from their private Channels, as if they
  had been deactivated under the new rule. It deletes only those membership rows. Members of those private Channels must add a reactivated Member again.
- The nightly backup now takes an online snapshot by default. Nothing changes for the data, the
  snapshot layout, or the restore, but a host that read `quiesced` backups in a monitor will see
  `local.mode` `online` and `outageMs` `0` in `status.json`. To keep the stop-and-copy method, set
  `CONFAB_BACKUP_MODE=quiesced` in `/etc/confab/backup.env`. The online snapshot needs Docker Engine
  26 or newer (on an older Docker each run falls back and says so), a local file system for `/data`
  (`ext4`, `xfs`, `btrfs`, `tmpfs`, `zfs`, `f2fs`, or `overlay`; an NFS, CIFS, FUSE, or 9p mount falls
  back), and the image `node:26.12.1-trixie-slim`, which the run pulls once if the host lacks it. The
  helper writes only SQLite's own side files in the Worker's SQLite directory: the wal-index (`-shm`),
  and beside a database `workerd` had closed an empty `-wal` and a `-shm`, which hold no data and which
  a stop-and-copy run leaves out of its copy. In one rare case (`workerd` writes to a database and
  closes it while the helper is reading it) a non-empty `-wal` stays until `workerd` next opens that
  database; the live data is intact, and a stop-and-copy run in between fails with `copy_failed`.
  Snapshots made
  by earlier versions (manifest version 1) still restore, list, verify, and upload; the new manifest
  is version 2, so an older checkout cannot restore a snapshot made by this one: upgrade the
  checkout before you restore on another host.
- The shipped `confab-backup.service` now has `TimeoutStartSec=6h` (it was 4h), because the run may
  try the online snapshot and then the stop-and-copy method. Install the new unit file as the next
  note says; a run under the old unit warns, naming the numbers, when the limits do not fit.
- An installed `confab-backup.service` keeps its old timeouts until you install the new unit file
  again (`sudo install -m 0644 deploy/systemd/confab-backup.service /etc/systemd/system/`, then
  `sudo systemctl daemon-reload`). Do this before you add backup destinations.
- A restore by 0.2.0-beta.2 or earlier that was interrupted left `/data/.confab-restore-old` with
  no `/data/.confab-restore-phase` next to it. To check, look at the data volume:
  `docker run --rm --network none --mount type=volume,source=confab_data,target=/data,readonly,volume-nocopy --entrypoint ls caddy:2.11.9 -la /data`.
  After the upgrade, a restore refuses while that directory exists, and so do
  `--discard-safety-copy` and `--roll-back-to-safety-copy`, because this version cannot tell how
  much of the data each side holds. The nightly backup still commits and uploads `/data` without
  that directory, then exits non-zero with `safety_copy_pending` every night until it is resolved.
  Copy the volume aside, then follow "A safety copy this version cannot read" in
  `docs/deployment.md`, which checks `/data` against the snapshot's manifest (every file there, and
  none shorter) before anything is deleted.

### Fixed

- The server starts on a host whose kernel has IPv6 turned off. The image listened on `*`, which needs
  IPv6, so `workerd` restarted in a loop and every page answered `503`. It now listens on `0.0.0.0`.
- Ctrl-C during a restore could leave chat down. The terminal's signal reached the Docker commands
  the restore runs, killing `docker compose up` or the data swap halfway, and a rollback could say
  the previous stack was back while a container sat in Created. Docker commands now run in a
  session of their own. A signal while the restore changes live state lets it finish (or roll
  back), then it exits 128 plus the signal number and says which happened. A rollback says the
  stack is back only once every service that ran before is running and the health check passes.
  A restore interrupted by SIGKILL leaves its safety copy for the operator: the next restore
  refuses before changing anything and names the command that resolves it. A failed restore on a
  new host removes the containers, network, and volumes it created.

## [0.2.0-beta.2] - 2026-12-20

### Added

- Optional outbound email settings: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` (`starttls` or
  `tls`), `SMTP_USERNAME`, `SMTP_PASSWORD`, and `MAIL_FROM`. Email is on only when `SMTP_HOST` and
  `MAIL_FROM` are both set. A partial or invalid combination makes every request, the health check
  included, answer `503` with code `configuration_error`; the logs name the setting once and never
  repeat a value. The mail host must be a public DNS name with a
  publicly trusted certificate, and there is no plaintext mode. A deployment without these
  settings behaves as before. See ADR 0008.
- Invite emails. With email on, creating an invite also emails the link (the subject names the
  Workspace; the body also names the inviting Admin and gives the 7-day expiry; names are defanged
  so they cannot add a link or an address); the invite and its copyable link exist either way,
  and the response says whether the email was sent or why not. Pending invites can be resent: the
  old link is revoked and a fresh one sent in one step. The Workspace page has a "Send test email"
  button that mails the signed-in Admin's own address and explains authentication, TLS,
  connection, timeout, and temporary (`4xx`) failures. An Admin's send waits at most 25 seconds. Resend and the test email have their own rate limits
  (`ADMIN_INVITE_RESEND_RATE_LIMIT_*`, `10 / 900s`; `ADMIN_EMAIL_TEST_RATE_LIMIT_*`, `5 / 900s`).
  The session response gains one boolean, `emailEnabled`.
- Self-service password reset by email, when email is on. The sign-in page offers "Forgot
  password?" and a Member asks for a link without an Admin. `POST /api/password-resets/request`
  answers one generic `202` for every address and every outcome (unknown, known, deactivated,
  malformed, email off, send failed, per-address or Workspace limit spent), and everything that
  depends on the address runs after the response and after a random 50 to 500 ms wait, so the answer
  never says whether an account exists and its timing does not in our measurements. A small timing
  signal remains for a caller on the same host or LAN (see `docs/deployment.md`). Only the caller's own IP limit is visible (`429`). Limits per IP, per address
  (stored hashed), and for the Workspace (`PASSWORD_RESET_REQUEST_{IP,EMAIL,GLOBAL}_RATE_LIMIT_*`),
  plus a cap of eight concurrent SMTP conversations shared with the Admin sends (an Admin send can
  now report the failure reason `busy`). The link lives one hour, works once, and never revokes an
  earlier link, so a stranger cannot lock a Member out; completing a reset now revokes every other
  pending link. `GET /api/setup` gains the boolean `emailEnabled`. The Members screen shows
  "requested from the sign-in page" for these links, and still shows a pending Admin-issued link
  after a later request.
- `compose.email.yaml`, an opt-in Compose override that attaches workerd to a second, non-internal
  `egress` network so it can reach the operator's SMTP server. The default stack is unchanged:
  workerd still has no route out. Turn it on with `COMPOSE_FILE=compose.yaml:compose.email.yaml`
  in `env/production.env`: Compose reads it through `.env`, and the backup and restore scripts run
  Compose from the repository directory without `-f`, so Compose applies the same line for them
  and upgrades, rollbacks, and restores keep email on. A restore whose env file sets
  `SMTP_HOST` without the override warns and prints the fix. The override lets the workerd
  container open outbound connections to any address and port the host can reach. Its bridge
  interface is named `confab-egress`, and "Outbound email" in `docs/deployment.md` shows a host
  firewall rule pair that holds it to the mail server. The docs now say that a
  mailbox protects each account once email is on, that SPF and DKIM are set up at the mail
  provider, and that click tracking must be turned off because it can drop or leak the token in
  the link's `#` fragment.
- Right-click context menus, also opened with the ContextMenu key, Shift+F10, or a long press on
  touch screens. They cover Messages (in the timeline, Thread panel, Pins, Search, and Mentions),
  links, Attachments, sidebar Channel and DM rows, and Members, including the Admin member actions
  on the Members page. Menus are keyboard navigable, stay inside the viewport, and respect
  reduced motion. The browser's own menu is kept in inputs, over selected text (also in Safari,
  which selects the word before the menu event), and with Shift held. A menu closes on wheel,
  touch-drag, or scroll keys rather than on every scroll, so an incoming message does not close
  it, and it closes when focus moves to a dialog such as the Quick Switcher. Escape in a submenu
  closes only the submenu.
- Leaving a private Channel, from the sidebar menu or the header Leave Channel button, asks for
  confirmation first. Public Channels still leave in one click.

### Changed

- The Caddy container no longer receives the whole production env file. Compose now passes it only
  `CONFAB_DOMAIN` and `CONFAB_ACME_EMAIL`, so it never holds `SMTP_PASSWORD`. Compose reads those two
  from the project's `.env`, so an existing install needs one step after upgrading: run
  `ln -s env/production.env .env` (or pass `--env-file env/production.env`). Without it every
  `docker compose` command stops with "CONFAB_DOMAIN is not set". The backup, restore, smoke, and
  test scripts pass `--env-file` themselves, and a restore accepts a `compose.yaml` that sets only those two
  variables for Caddy. Restoring a snapshot from before this change brings the old `compose.yaml`
  back, and the restore warns that Caddy then loads the whole env file.
- The hover action bar and the new menus share one permission function for react, reply, pin,
  edit, and delete. The Notification preference options and the last-Admin rule are also shared.
- A new direct message opened with `?to=` no longer replaces a recipient you picked first, and
  shows a notice when that Member is not active.
- Search reads only Messages in the caller's own Channels and DMs and stops after one page, and
  editing or deleting a Message no longer scans the Search index. In local tests in workerd with
  300,000 Messages the caller can read and 300,000 they cannot, a common-word search takes about
  37 ms instead of about 414 ms, `in:#general` about 12 ms instead of 223 ms, and an edit about
  31 ms instead of 84 ms. Searches that were already fast stay about as fast: a rare word, or a
  `from:` author or `has:attachment` with few matches, takes well under a millisecond to a few
  milliseconds either way.
- A Conversation's unread count now stops at 100. Counts below 100 are exact as before. At 100
  the API and `read-state.updated` carry `unreadCount: 100`, which means "100 or more", and every
  badge and label shows `99+`. Sending or deleting a root Message no longer reads the whole unread
  backlog of every Member who is far behind. Migration 20 adds `messages_live_root_idx`, an index
  of live root Messages, so a recount also skips root Tombstones.
- Recounting unread Mentions now reads only the Mentions after each read position. Before, every
  root send and root delete read every Mention of every Member in the Conversation, read or not.
  Mention counts are unchanged and stay exact, with no cap. Migration 21 stores each Mention's
  Thread root and sequence (`message_mentions.root_message_id` and `sequence`) and each Thread
  participant's newest Reply Mention (`thread_participants.mention_sequence`), and fills them in
  for existing Mentions in the same step. In local tests the migration takes about 60 ms on a
  600,000-Message Workspace. In local tests in workerd, a root send in a 600,000-Message Channel
  with three Members who never opened it reads 9,274 rows instead of 521,673 before both changes,
  and takes about 2.5 ms instead of about 47 ms. Root delete changes the same way.
- Messages dated before 1970 or after 2248, and bursts of more than 1,024 Messages in one
  millisecond, no longer fail to send. A Message that cannot be indexed is still sent and
  delivered, and the server logs a `messages not searchable` warning with the count.
- Search results render Message formatting (bold, italics, code, links) the way the timeline
  does, instead of showing the raw Markdown. Block formatting such as code blocks, quotes, and
  lists is shown as plain text on one line. Matched words are still highlighted.

### Fixed

- A `$` in an env file value is expanded by both Compose and workerd, so a password such as
  `"ab$cd"` reached workerd as `ab`, and Compose printed part of it in a warning. The docs now say
  to write each `$` as `\$` inside double quotes, with the other measured quoting rules in
  `env/production.env.example`. The backup and restore scripts no longer show Compose's own
  output, which can quote env file text in several kinds of message. When a Compose command fails,
  or succeeds but prints warnings, they say how many lines they held back and print a read-only
  `docker compose config -q` command, with the same env file and bind settings, that shows them.
- A restore no longer trusts the scripts' own reading of the env file to decide what Compose runs.
  A snapshot env file that is also valid Compose YAML and set `COMPOSE_FILE: ...` in the colon form
  Compose accepts could make a later plain `docker compose up -d` load the env file as a Compose
  file and start any container, while the restore validated `compose.yaml` alone and reported
  success. Now every script runs Compose the way an operator does (from the repository directory,
  without `-f`) and the restore validates what Compose itself renders, `compose.override.yaml`
  included. Before writing anything it also refuses a snapshot env file with any `COMPOSE_` setting
  other than the two `COMPOSE_FILE` lines, or with a `CONFAB_ENV_FILE` that would mount a different
  file into workerd. The `egress` network is accepted only when the env file names
  `compose.email.yaml`.
- A snapshot taken with any `SMTP_*` or `MAIL_FROM` setting while Caddy still loaded the whole env
  file can be restored again; the restore check no longer rejects those names in Caddy's rendered
  environment. The same holds for `COMPOSE_FILE=compose.yaml:compose.email.yaml`, and a test now
  fails when `env/production.env.example` documents a setting that check would reject.
- The backup warns when the restore would refuse the snapshot it is taking, and names each
  problem. Before, such a snapshot was found unrestorable only at restore time.
- Security: the restore validator let Caddy mount any named volume at `/data` or `/config`,
  workerd's `data` volume included, and a snapshot also restores `docker/Caddyfile`, so a hostile
  snapshot could give Caddy the database and the attachment store. Caddy may now mount only
  `caddy-data` and `caddy-config`, workerd only `data`, and a volume or network `name:` must be
  the one Compose gives it (`<project>_<key>`), so neither can point at another project's
  volume or network.
- The restore could act on a different Compose project than the operator's own commands. It
  took the project name from the snapshot while a plain `docker compose` uses the `name:` in
  `compose.yaml`, so a snapshot whose `compose.yaml` named another project made the next
  `docker compose up -d` start a second stack with an empty data volume. The restore now takes the
  project from `CONFAB_PROJECT` or from the `compose.yaml` in place, and the snapshot's
  `compose.yaml` must name the same project.
- A failed restore could leave production down: the rollback's restart ran the env-file check,
  which could refuse the previous env file. The restore now checks the env file in place before it
  stops anything, and the rollback restart no longer runs that check.
- `pnpm smoke:production` and `pnpm test:backup-restore` failed on any checkout with the `.env`
  link these docs ask for, and read a developer's `compose.override.yaml` and exported
  `COMPOSE_FILE`. They now run in a temporary project directory of their own.
- A restore run by an operator in the `docker` group who is not root left the app down. The
  restored env file kept that operator's own group, so workerd (UID/GID `65532`) could not read it
  and exited, and the restore rolled back after the data swap. The restore now gives the env file
  group `65532` through the pinned root helper container (no network, only `CAP_CHOWN`, only that
  file mounted) before moving it into place, and every restored or rolled-back file keeps the owner
  it had. If the helper cannot run, the restore stops before stopping anything, with the previous
  env file in place. A snapshot whose env file mode `workerd` could not read is refused before any
  write.
- A failed restore on a new host left the restored stack running: the rollback deleted the env file
  it had created and then ran `docker compose down`, which Compose refuses without it. The rollback
  now removes the restored containers first.
- The install steps said to make `env/production.env` owned by root, which a `docker`-group
  operator cannot read for a backup, and the README quick start set only the mode, which `workerd`
  cannot read. Both now say `sudo chown "$(id -un)":65532 env/production.env && chmod 640
  env/production.env`: the account that runs backup and restore owns the file and can edit it
  without `sudo`.

### Upgrade notes

- An install whose `compose.yaml` says `name: team-chat` (a Team Chat build, such as the commit
  tagged `v0.2.0-beta.1`) needs its own steps: the rename changed the Compose project, the Worker
  name, and the R2 bucket name, and workerd keeps data under all three, so the usual upgrade
  starts on an empty volume with the first-run setup page. "Upgrading from a Team Chat install" in
  `docs/deployment.md` moves the data with the new `scripts/migrate-team-chat-data.sh`, adds a
  `CONFAB_*` copy of each `TEAM_CHAT_*` setting with the new `scripts/migrate-team-chat-env.sh`
  (it removes the old ones once you no longer need to go back), and renames the systemd units. A
  restore of a Team Chat snapshot now stops with a pointer to those steps. A restore whose
  snapshot names another project names both projects and offers no command that acts on the
  snapshot's. It also stops, before it changes anything, when the target project has a container
  that Compose did not create from this checkout's directory.
- Migration 18 changes the Search index. The migration itself is quick; the server then rebuilds
  the index from your Messages in the background, starting with the newest. Until the rebuild
  finishes, Search shows "Search is unavailable while its index is rebuilt after an upgrade" and
  the API answers `503`; everything else works, with requests delayed by at most about 60 ms.
  In local tests the server answered its first request within 0.3 seconds of starting at every
  size, and Search was back after about 9 seconds with 1,000,000 short Messages and about 49
  seconds with 60,000 Messages of 10,000 characters. See "Upgrade procedure" in
  `docs/deployment.md` for the log lines to expect if something goes wrong.
- Take a backup before upgrading: rolling back to an earlier version needs a restore of that
  backup, because earlier versions refuse a database that has Migration 18.
- If the repository has its own `.env` file (earlier docs suggested one for `CONFAB_HTTP_BIND` and
  `CONFAB_HTTPS_BIND`), the backup and restore scripts now stop until you merge it: move its
  settings into `env/production.env`, then `rm .env && ln -s env/production.env .env`. See
  "Configuration" in `docs/deployment.md`.
- The scripts now require the Compose file to be named `compose.yaml`, and with email on,
  `compose.email.yaml` must sit next to it.
- `CONFAB_PROJECT`, when set, must now equal the `name:` in `compose.yaml` (the project a plain
  `docker compose` uses); the backup stops otherwise. A restore without it uses the `name:` of the
  `compose.yaml` in place, never the snapshot's recorded name, and stops when it can read neither.
  The snapshot's `compose.yaml` must name that same project, or the restore stops before writing
  anything.

## [0.2.0-beta.1] - 2026-12-19

First public beta. It includes everything from the V1 release and the earlier beta milestones
listed below. The database schema is at migration 16.

### Upgrade notes

- Every user signs in once after upgrading, because the session cookie was renamed to
  `confab_session` (`__Host-confab_session` on HTTPS deployments).

### Security

- Invitation and reset links created by an Admin are revoked when that Admin is deactivated or
  demoted.
- Password reset links are revoked when the password changes.
- The first-run setup token no longer changes while the server sits idle.
- The session cookie uses the `__Host-` prefix on HTTPS deployments.
- The app sends the HSTS header itself, and Caddy replaces the upstream value rather than adding a
  second one.
- The development server binds to localhost only.
- Search work is bounded to the caller's own conversations, including filter-only queries.

### Added

- Full-text Message search (`GET /api/search` and the `/search` page) built on SQLite FTS5 inside
  the Workspace Durable Object. It indexes Message bodies, Replies, and Attachment filenames, and
  supports `in:#channel`, `from:@handle`, `has:attachment`, and quoted phrases. Results respect
  Channel and DM privacy.
- Anchored Message windows and jump-to-message from search results, Pins, and Mentions, using the
  `around` and `after` cursors, with a "Jump to latest" control.
- Per-Conversation notification preferences (`all`, `mentions`, `muted`) saved on the server and
  synced across tabs. Muted Conversations are dimmed and silenced. Per-device desktop
  notifications and sound chimes can be switched on in the profile dialog.
- Tab-title and favicon unread indicators.
- Online Presence, derived from open WebSockets with no extra database writes.
- Editable Channel topics (1 to 250 characters) and Conversation Pins (up to 25 per
  Conversation).
- Clipboard image paste and drag-and-drop uploads in all composers, and a keyboard-accessible image
  Lightbox.
- Smoke and backup/restore drills now cover search, topics, Pins, and notification preferences.

### Changed

- Own palette and design tokens for the UI, plain theme tokens with a dark override block, and a
  contrast check (`pnpm check:contrast`) in `pnpm check`.
- Faster unread counts through covering indexes, batched realtime fanout reads, and memoized
  timeline rows.
- Production error boundary for the web app.

### Earlier milestones included in this release

- **0.1.0-beta.2, security hardening (migration 15):** IPv6 `/64` client IP canonicalization,
  separate sign-in rate limit buckets with a global per-email emergency cap, per-Member throttles
  for common actions, a 50-distinct-emoji Reaction cap per Message, a unified Workspace storage
  quota with pre-body Avatar admission, sessions that roll forward at most hourly, a single-pass
  WebSocket upgrade check, centralized security headers with a tight Content Security Policy,
  uniform access responses for private Conversations, closing WebSockets on unsolicited client
  frames, and stricter snapshot restore validation.
- **0.1.0-beta.1, beta readiness (migrations 13 and 14):** a Slack-inspired UI overhaul, uploaded
  User Avatars with live identity updates, a declarative Worker router, a unified Durable Object
  effects runner, decoupled web sync stores, and the `pnpm seed:dev` sample data seeder.
- **V1:** setup, invite-only accounts, Admin and Member roles, Channels and DMs, Threads and
  Replies, edits and Tombstones, Reactions, safe Markdown and Mentions, read state and unread
  counts, Attachments, realtime delivery, Caddy TLS ingress, quiesced backups, verified restores,
  and upgrade runbooks.

### Known limitations

See the "Known limitations and interpretations" and "Approved deferred / out-of-scope list"
sections of [docs/release-notes.md](docs/release-notes.md). Notable gaps: no email, SSO, bots,
webhooks, mobile push, group DMs, message retention, or clustering.

[0.2.0-beta.2]: docs/release-notes.md
[0.2.0-beta.1]: docs/release-notes.md
