# 28: The restore validator ignores sub-options of long-form volume entries

Status: needs-triage

**Found by:** fourth independent review of `feature/email-deployment`. Established by running the raw and rendered validators.

**What happens:** `normalizeComposeVolumeEntry` (`scripts/lib/compose.mjs`, about lines 617-637) ignores `volume:` and `bind:` sub-options. These pass both checks: `volume: {subpath: x}` on Caddy's `/data`, `volume: {subpath: ../confab_caddy-data/_data}` on workerd's `/data`, and `bind: {propagation: rshared, create_host_path: true}` on the Caddyfile. Volume ownership still holds, because the source volume is pinned. Whether Docker refuses a subpath that leaves the volume was not confirmed (no daemon).

**Direction:** reject unknown sub-keys so the validator matches its "approved shape" claim.
