# Images pinned by tag rather than digest

Status: needs-triage

Source: pre-release security audit (low). compose.yaml and docker/*.Dockerfile pin images by version tag (caddy, workerd, node). Tags are mutable; pinning by digest makes builds reproducible and tamper-evident. Needs a decision on how digests are refreshed (Renovate/Dependabot or a script) and registry access to resolve them.
