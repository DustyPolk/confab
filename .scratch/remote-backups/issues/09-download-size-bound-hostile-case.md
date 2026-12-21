# The download-size bound has no Docker case, and the free-space check ignores block rounding

Status: needs-triage

Found while fixing review 4, finding 8, of issue 08 (`feature/backup-remote-restore`).

## What happens now

`withFetchedSnapshot` measures the staging tree's disk blocks every 2 seconds while `restic restore`
runs. Past the manifest's total plus 10%, plus (2 × files + 16384) allocation units (the unit is the
larger of statfs `bsize` and the blocks a one-byte probe takes in the staging directory, so ext4
bigalloc clusters count; review 5, item 9), it stops the
download and refuses it (`staging_invalid`). Unit tests drive this through the fake restic session.
No Docker test proves it against real restic, because restic's own tools cannot build a
repository whose content blobs hold more than its trees declare. `restic backup` writes truthful
node sizes, and `restic ls` reports those sizes, which the listing check compares with the
manifest. Building one means forging and encrypting tree blobs (AES-256-CTR, Poly1305-AES, keys
from the scrypt-wrapped master key) outside restic.

What bounds the write today, in order:

1. The manifest's sizes, checked against free space before the download (plus 10%).
2. `restic ls` sizes, compared with the manifest before the download.
3. The watcher above, during the download. Between two measurements restic can write about
   2 seconds of throughput past the limit before it is stopped.
4. The destination's time budget (`CONFAB_DEST_<ID>_BUDGET_MINUTES`).

Also: the free-space check (step 1) counts bytes, not blocks. A Workspace of very many small
Attachments can pass it and still fill the disk, since each file takes at least one block. The
watcher allows for block rounding, so it does not refuse such a download; the disk may simply run
out first.

And: run as root, restic restores files as root (it cannot chown them) and still applies their
recorded modes, setuid included, inside the 0700 backup directory until the staging is removed. The
restore copies with `cp -a` and then `chown -R 65532:65532`, which clears setuid and setgid, so
none reaches `/data`.

## To decide

- Build a forged-repository fixture (a small Go or Node tool that writes restic's format) for a
  Docker case, or accept the unit test and the bound above.
- Count blocks in the free-space check (`requiredBytes` plus a per-file block allowance).
- Have a post-download walk refuse setuid and setgid modes in staging.
