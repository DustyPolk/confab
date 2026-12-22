# 09: Ctrl-C spares a Docker command that is starting

**What to build:** An operator who presses Ctrl-C during a restore, just as a Docker command starts, no longer makes a good restore roll back. The Ctrl-C is still noticed and reported as today.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 38, 39

**Pull request:** 4 (Restore)

- [x] A test runs the restore script as a process against a stand-in Docker program and reproduces the failure on the code before this ticket: a signal between the start of a command and its move into its own session ends it before Docker runs.
- [x] With the fix, that command runs to its end and the restore goes on.
- [x] The Ctrl-C is still noticed, and the operator sees the same report as today.
- [x] A command that really fails, times out, or is ended on purpose is still reported as a failure.
- [ ] The Docker crash tests pass unchanged.
- [x] The restore run is not restructured.
