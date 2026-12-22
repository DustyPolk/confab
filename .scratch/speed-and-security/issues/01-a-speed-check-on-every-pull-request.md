# 01: A speed check on every pull request

**What to build:** A check that opens Confab in a browser, times the journeys in `docs/performance.md`, and fails a pull request that makes one worse.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] One command times reopening, switching to a Conversation opened before, sending, and typing, with the laptop and slow phone settings from `docs/performance.md`.
- [x] It also counts the requests, and the steps that wait for each other, for opening and for switching. These don't depend on how fast the machine is, so they have exact limits.
- [x] Times use medians and an allowance chosen from repeated runs on the CI runner, written down with the numbers. The same code run ten times passes ten times.
- [x] CI runs it, and a failure names the journey, the limit, and the result.
- [x] The limits start at today's values. Each later speed ticket lowers them.
- [x] The typing row in `docs/performance.md` is filled in.

## Comments

The limits and allowances come from ten runs on the CI runner on 2026-12-22, listed in
`docs/performance.md`. All ten pass with them. The first limits were the times of the development
machine, and tickets 06 to 09 made Confab faster before the CI runs, so the limits now hold that result.
