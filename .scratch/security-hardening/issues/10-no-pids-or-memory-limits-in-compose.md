# No pids or memory limits in compose.yaml

Status: done

Done in `.scratch/speed-and-security/issues/05-tighten-the-production-containers.md`: both services have memory and process limits.

Source: pre-release security audit (low). Services in compose.yaml set no pids_limit, mem_limit or cpu limits, so a runaway process or fork bomb can exhaust the host. Choose sensible defaults for Caddy and workerd (the 25 MB attachment limit and SQLite working set inform memory) and verify under load with Docker.
