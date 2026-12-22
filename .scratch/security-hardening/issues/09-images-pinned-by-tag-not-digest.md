# Images pinned by tag rather than digest

Status: done

Done in `.scratch/speed-and-security/issues/05-tighten-the-production-containers.md`: the Caddy, workerd and Node images are pinned by digest, and Dependabot refreshes them. The app's own image is not; that ticket says why.

Source: pre-release security audit (low). compose.yaml and docker/*.Dockerfile pin images by version tag (caddy, workerd, node). Tags are mutable; pinning by digest makes builds reproducible and tamper-evident. Needs a decision on how digests are refreshed (Renovate/Dependabot or a script) and registry access to resolve them.
