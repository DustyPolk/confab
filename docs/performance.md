# Speed limits

Confab should feel instant. These limits are what "instant" means here. Server capacity is a separate
subject, in [capacity.md](capacity.md): the number of Members one deployment serves must not go down,
but raising it is not a goal.

## The limits

Times are medians, from the action to the first frame that shows the result.

| Action | Laptop | Slow phone | Laptop, 2026-12-22 | Slow phone, 2026-12-22 |
| --- | --- | --- | --- | --- |
| Switch to a Conversation opened before | 50 ms | 100 ms | 95 ms | 423 ms |
| Reopen Confab until Messages show | 150 ms | 300 ms | 370 ms | 1,036 ms |
| Your own Message shows after Enter | next frame | next frame | 7 ms | 32 ms |
| A typed character shows | next frame | next frame | not measured | not measured |

"Next frame" means within 16 ms on the laptop and 33 ms on the slow phone.

**How it was measured:** headless Chromium against the production build, four Channels of 60 Messages.
"Laptop" adds 50 ms to every request. "Slow phone" adds 100 ms and makes the processor four times
slower. The slow phone is a stand-in, not a real one. Check a real iPhone before you call the phone
limits met.

**Where the time goes today**

- Reopening makes four requests one after another: setup status, session, Conversations, Messages.
- Switching forgets the Conversation you left. Coming back requests the Messages again, along with
  every Channel, the member list, and the Pins.
- On the slow phone about 100 ms of a 423 ms switch is the network. The rest appears to be rendering,
  so keeping Messages in memory is not enough there.

## Keeping them

- A change must not make a limit worse. While a limit is unmet, the last measured value is the limit.
- A pull request that adds a request to opening or switching says why.
- Security comes first: see [security-model.md](security-model.md).

The check that enforces this is not built yet:
`.scratch/speed-and-security/issues/01-a-speed-check-on-every-pull-request.md`.
