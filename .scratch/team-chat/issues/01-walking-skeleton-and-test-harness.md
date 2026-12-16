# 01: Walking skeleton and black-box test harness

**What to build:** A developer can start the application with one containerized development command and see a real React/Vite SPA served by pinned workerd, a live health endpoint backed by the Workspace Durable Object, and a repeatable black-box test harness that launches the built app with a fresh data directory. This is the walking skeleton every later ticket builds on.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A single containerized development workflow runs Vite with HMR and workerd in watch mode, with source bind-mounted, dependencies containerized, and the SPA reachable through the Vite port while API and WebSocket traffic is proxied to workerd.
- [ ] The app builds and runs against the pinned workerd version with its fixed Worker name, a Workspace Durable Object using SQLite storage, a migration runner initialized for future schema migrations, and the built SPA served by workerd with SPA fallback.
- [ ] A health endpoint reports Worker and Workspace DO liveness without exposing sensitive details; binding checks are extended when bindings are introduced.
- [ ] A black-box test harness starts the production-style built app under pinned workerd on a random port with a fresh temporary data directory, captures stdout/stderr for later setup-token use, and provides cookie-jar HTTP and WebSocket clients, unique identifier helpers, and bounded polling utilities.
- [ ] The harness runs at least one integration smoke test through the running app boundary and one narrow pure-function unit test; test processes, ports, and temporary data directories are cleaned up afterward.
- [ ] Vitest is configured for unit and integration tests and Playwright is configured for Chromium browser tests; a basic browser smoke can load the served SPA.
- [ ] No host Node installation is required for the normal development workflow, and no third-party CDN or external runtime service is required to load the SPA.
