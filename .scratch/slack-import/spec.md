# Slack import

**Status:** in progress

An Admin brings the public Channels of a Slack export into Confab. Two pull requests, one ticket each:

1. The server takes an import in parts, publishes it, and removes it.
2. The Admin page that reads the export file and sends it.

Not part of this: private Channels, direct messages, Slack's files (their links stay), Pins, and importing into a Channel that exists.

## Decisions

See ADR-0020.

## Rules it touches

S1, S2, S3, S4, S5, S9, S10, and S11 in `docs/security-model.md`.
