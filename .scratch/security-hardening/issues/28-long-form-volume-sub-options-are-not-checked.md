# 28: The restore validator ignores sub-options of long-form volume entries

Status: done

**Found by:** fourth independent review of `feature/email-deployment`. Established by running the raw and rendered validators.

**What happens:** `normalizeComposeVolumeEntry` (`scripts/lib/compose.mjs`, about lines 617-637) ignores `volume:` and `bind:` sub-options. These pass both checks: `volume: {subpath: x}` on Caddy's `/data`, `volume: {subpath: ../confab_caddy-data/_data}` on workerd's `/data`, and `bind: {propagation: rshared, create_host_path: true}` on the Caddyfile. Volume ownership still holds, because the source volume is pinned. Whether Docker refuses a subpath that leaves the volume was not confirmed (no daemon).

**Direction:** reject unknown sub-keys so the validator matches its "approved shape" claim.

## Comments

**Fixed on `fix/restore-review-issues`** (commit "fix(compose): refuse volume sub-options outside the short syntax's shape").

- A long-form volume entry may now set only `type`, `source`, `target`, `read_only`, and the options object of its own type: an empty `volume: {}`, or `bind: {}` with at most `create_host_path` (a boolean). That is what Compose renders for the short syntax: Compose 5.8.1 renders `bind: {}` and `volume: {}` for the repository's `compose.yaml` (run here), and older Compose versions are known to render `bind: {create_host_path: true}`. Everything else (`subpath`, `nocopy`, `propagation`, `selinux`, `recursive`, `consistency`, `tmpfs`, `image`, or the other type's options) is refused, in both the raw and the rendered check.
- Docker 29's daemon does refuse a subpath that leaves the volume ("invalid mount config for type "volume": subpath must be a relative path within the volume", run here), so the second example was not reachable; the validator no longer relies on that.
- Test: `test/unit/backup.test.ts`, "refuses volume entries with sub-options beyond the short syntax's, rendered and raw" (the three examples above plus `nocopy`, `selinux`, bind options on a volume, and `consistency`; `bind: {create_host_path: true}` stays accepted). It failed before the fix on the first case.
