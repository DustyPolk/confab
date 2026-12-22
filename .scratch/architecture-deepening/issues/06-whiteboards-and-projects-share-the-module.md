# 06: Whiteboards use the Channel content module, and Projects share its rules

**What to build:** Whiteboards become the second adapter of the Channel content module. Projects use its access steps, delete rule, and failure responses, and keep the rest of their own code. Members see no difference.

**Blocked by:** 05 (Notes run on the Channel content module)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32

**Pull request:** 2 (Channel content)

- [ ] Whiteboards keep only what is their own: merging Elements, versions, and their size limits.
- [ ] Projects are not merged into the module beyond the access steps, delete rule, and failure responses.
- [ ] No copy of the access order, delete rule, or shared failure responses is left on the server.
- [ ] There is no schema change, Migration, or route change.
- [ ] The access suite and the existing Notes, Whiteboards, and Projects tests pass unchanged. Only after that may tests that the access suite duplicates be removed.
