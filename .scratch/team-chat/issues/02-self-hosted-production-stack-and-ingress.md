# 02: Self-hosted production stack and ingress

**What to build:** A self-hoster can build and start the production stack with one Compose command on a single Linux host, reach the app through Caddy over HTTPS, and trust the hardened workerd container, health checks, and logs.

**Blocked by:** 01 — Walking skeleton and black-box test harness

**Status:** ready-for-agent

- [ ] A multi-stage production build compiles the SPA and prebundles the Worker into an image based on the pinned workerd image, requiring no build tools or shell at runtime.
- [ ] The production app runs as a non-root user with a read-only root filesystem, a named data volume, read-only environment configuration, dropped capabilities, and a 30-second stop grace period.
- [ ] Production Compose runs workerd on a private network with Caddy publishing ports 80/443, automatically managing TLS for a configured domain, proxying HTTP and WebSockets, compressing responses, writing JSON access logs, and actively checking the health endpoint. Live WebSocket verification through Caddy lands with ticket 10.
- [ ] The app emits JSON log lines to stdout and never logs passwords, session tokens, invite/reset tokens, Attachment bytes, or message bodies; workerd runtime logs remain plain text and Caddy access logs are JSON.
- [ ] A production-like smoke verifies the SPA, health endpoint, HTTPS/ingress behavior or a documented local-CA/HTTP equivalent, and log output; the deployment configuration, required environment variables, and TLS requirements are documented.
- [ ] No external object store, database, SMTP, CDN, or managed service is required or introduced by the production stack.
