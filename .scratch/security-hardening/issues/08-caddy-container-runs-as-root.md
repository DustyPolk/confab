# Caddy container runs as root

Status: done

Done in `.scratch/speed-and-security/issues/05-tighten-the-production-containers.md`: Caddy runs as `65533:65533` with no capabilities, and keeps its state in new volumes.

Source: pre-release security audit (low). The Caddy service in compose.yaml runs as UID 0 inside the container (with cap_drop ALL plus NET_BIND_SERVICE, read-only rootfs, no-new-privileges). Consider a non-root user with the bind capability or unprivileged port mapping. Needs Docker verification: ACME storage volume ownership and port 80/443 binding.
