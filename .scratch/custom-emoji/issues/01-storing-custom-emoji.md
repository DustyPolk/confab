# 01: Storing Custom emoji

**What to build:** The server can take, list, serve, and remove Custom emoji, and backups hold them.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A Member can add one with a name and a picture. A taken name is refused, also when two people send it at the same moment.
- [x] Too large, too many, a full Workspace, a wrong name, and a wrong kind of file each have a clear error. The size is checked before the body is read.
- [x] A file is accepted only if its first bytes are those of a PNG, JPEG, WebP, or GIF. Avatars still refuse GIF.
- [x] Whoever added it or an Admin can remove it. Others get a refusal. What a deactivated Member added stays, and an Admin can remove it.
- [x] A removed picture stops being served at once. Its bytes go through the clean-up queue after the R2 delete grace, like an Avatar's.
- [x] An upload that breaks off leaves nothing behind.
- [x] Pictures are served only to signed-in Members, with the same sandbox headers as other uploads (rule S10), and the browser may keep them because an address never gets another picture.
- [x] The list of names comes with the opening answer, so opening Confab takes no extra request. A test with 500 entries checks its size, and `pnpm check:speed` passes.
- [x] Every open tab learns of an added or removed one at once.
- [x] The backup view lists the pictures as required files, and the snapshot helper knows the new kind. `pnpm test:backup-restore` and `pnpm test:backup-online` cover one that is stored and one whose upload is still running.
- [x] Someone who upgrades without the new scripts gets a clear failure and never a Snapshot that lacks files. Decide whether `backup_contract` needs a new version, and write down why.
- [x] Bots and webhooks can't add or remove any.
- [x] Every route has a rate limit and an entry in the tests for S1, S2, and S9.

**Notes**

- `src/worker/domain/avatars.ts` and `src/worker/domain/local-r2.ts` do the same job for Avatars: reserve, store, set, and queue the delete. Share that code where it fits.
- `backup_contract` went to version 2. With version 1, the old scripts would work after the upgrade until somebody adds the
  first emoji, and then fail without advice. Now they refuse at once with "Upgrade the backup scripts" (ADR 0005).
- Adding and removing have a rate limit. Listing and serving have none, like the other reads: rule S9 covers routes that
  write, send, or search.
- An upload in flight reserves in `pending_avatars`, so its limits, expiry, and clean-up are those of Avatars.
- 500 entries add about 72 KB to the opening answer, 17 KB compressed.
