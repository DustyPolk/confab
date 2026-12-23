# 01: Storing Custom emoji

**What to build:** The server can take, list, serve, and remove Custom emoji, and backups hold them.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A Member can add one with a name and a picture. A taken name is refused, also when two people send it at the same moment.
- [ ] Too large, too many, a full Workspace, a wrong name, and a wrong kind of file each have a clear error. The size is checked before the body is read.
- [ ] A file is accepted only if its first bytes are those of a PNG, JPEG, WebP, or GIF. Avatars still refuse GIF.
- [ ] Whoever added it or an Admin can remove it. Others get a refusal. What a deactivated Member added stays, and an Admin can remove it.
- [ ] A removed picture stops being served at once. Its bytes go through the clean-up queue after the R2 delete grace, like an Avatar's.
- [ ] An upload that breaks off leaves nothing behind.
- [ ] Pictures are served only to signed-in Members, with the same sandbox headers as other uploads (rule S10), and the browser may keep them because an address never gets another picture.
- [ ] The list of names comes with the opening answer, so opening Confab takes no extra request. A test with 500 entries checks its size, and `pnpm check:speed` passes.
- [ ] Every open tab learns of an added or removed one at once.
- [ ] The backup view lists the pictures as required files, and the snapshot helper knows the new kind. `pnpm test:backup-restore` and `pnpm test:backup-online` cover one that is stored and one whose upload is still running.
- [ ] Someone who upgrades without the new scripts gets a clear failure and never a Snapshot that lacks files. Decide whether `backup_contract` needs a new version, and write down why.
- [ ] Bots and webhooks can't add or remove any.
- [ ] Every route has a rate limit and an entry in the tests for S1, S2, and S9.

**Notes**

- `src/worker/domain/avatars.ts` and `src/worker/domain/local-r2.ts` do the same job for Avatars: reserve, store, set, and queue the delete. Share that code where it fits.
