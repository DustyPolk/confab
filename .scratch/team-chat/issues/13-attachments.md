# 13: Attachments

**What to build:** A Member can upload up to 10 files per Message (25 MB each) to local R2, send text, Attachments, or both, preview safe images inline, download other files, and rely on 24-hour expiry of unclaimed uploads. Download access follows Conversation membership, and deleting a Message removes its Attachments. Works in Channels, DMs, roots, and Replies.

**Blocked by:** 12 — Edit, delete, Tombstones, and public-Channel moderation

**Status:** ready-for-agent

- [ ] A Member can upload individual files as pending Attachments through a streamed request; uploads enforce 25 MB per file, arbitrary file types, opaque R2 object keys, and rejection of empty or malformed uploads without buffering the whole file; sending enforces at most 10 Attachments per Message.
- [ ] Sending a root Message or Reply can reference 0–10 pending Attachment IDs owned by the sender; claim is atomic with Message creation; foreign, expired, already-claimed, or too many IDs are rejected; Attachment-only Messages become valid.
- [ ] Pending Attachments are invisible to other Members and expire after 24 hours; scheduled Workspace DO cleanup removes expired objects and metadata, and failed R2 cleanup is retried via alarms.
- [ ] Authorized Conversation Members can stream-download attached files with original filename and content type; safe raster images (PNG, JPEG, GIF, WebP) may preview inline, while all other types including SVG and HTML download with attachment disposition and `nosniff`; non-members and pending or nonexistent Attachments are denied or not-found.
- [ ] Deleting a Message removes its Attachments' metadata and R2 objects so they cannot be downloaded; Attachment metadata appears consistently in Channels, DMs, roots, and Replies.
- [ ] The composer supports file selection, upload progress, retry, removing pending Attachments, and clear errors; the timeline renders inline image previews and download cards, and respects access and size/count limits.
- [ ] Integration tests cover streaming upload and download, 25 MB, 10-file, and Attachment-only boundaries, pending ownership, claim atomicity, expiry logic, access checks, MIME/disposition behavior, deletion cleanup, Channels/DMs/Replies, and retries; unit tests cover expiry and limit validation; browser coverage includes upload and download.
