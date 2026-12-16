# 16: Formatting and structured mentions

**What to build:** Messages render a safe Markdown subset with no raw HTML or embeds, and direct `@handle` mentions resolve to structured Mentions only for active Members with Conversation access and render as chips; unknown or non-member handles stay plain text, and editing reconciles Mentions.

**Blocked by:** 12 — Edit, delete, Tombstones, and public-Channel moderation

**Status:** ready-for-agent

- [ ] Message bodies render bold, italic, strikethrough, inline code, fenced code blocks, blockquotes, and safe links; raw HTML, scripts, embeds, and unsafe link schemes are never rendered, while plain text remains readable.
- [ ] Direct `@handle` occurrences resolve to structured Mentions only when the Handle belongs to an active Member with access to the Conversation; valid mentions render as chips, while unknown, inactive, or non-member handles remain plain text and create no Mention record.
- [ ] Mentions can be added or removed by editing a Message, and Mention records reconcile on edit; Tombstoned Messages carry no Mentions; direct mentions only, with no `@channel`, `@here`, or group mentions.
- [ ] Structured Mention data appears in Message and Thread responses; formatting and mentions work in Channels, DMs, roots, and Replies; the composer offers Handle autocomplete from the member picker.
- [ ] No raw HTML or embeds, link previews, custom emoji, or Mentions view and unread counts are delivered here; ticket 17 builds the Mentions view, unread Mentions, and mention-based Thread participation.
- [ ] Integration tests cover formatting and rendering safety, mention resolution for active, non-member, and unknown handles, edit reconciliation, and no-raw-HTML behavior; unit tests cover Markdown and mention parsing; browser coverage verifies rendering and mention chips.
