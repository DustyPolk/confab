# 04: Composer Clipboard Paste, Drag-and-Drop Uploads & Image Lightbox

**What to build:** Upgrade Channel, DM, and Thread Reply composers to accept clipboard image paste and drag-and-drop file uploads through the existing Attachment pipeline, and add a keyboard-accessible full-size Image Lightbox modal when clicking inline raster image Attachments.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Pasting an image from the clipboard (`Ctrl/Cmd+V`) into any Channel, DM, or Thread Reply composer extracts the image file, assigns a clean deterministic filename (`pasted-image-YYYYMMDD-HHMMSS.<ext>`) when missing or generic, and uploads it via the existing Attachment draft/upload flow while keeping normal text paste unaffected.
- [ ] Dragging and dropping one or more files onto any Channel, DM, or Thread Reply composer area displays a clear visual drop-target overlay and queues dropped files through the existing 25 MB / 10-file Attachment validation and upload flow.
- [ ] Clicking any loaded inline raster image Attachment in a Conversation timeline or Thread panel opens a keyboard-accessible `ImageLightbox` modal displaying the full image (via the existing authenticated `/api/attachments/:id` URL, requiring zero CSP changes), filename and size metadata, and a direct Download link.
- [ ] The Lightbox modal supports `Escape`, backdrop click, and Close button to dismiss, plus `ArrowLeft` / `ArrowRight` and previous/next controls when a Message has multiple inline image Attachments, and restores focus cleanly on close.
- [ ] Unit tests (pasted filename generation & candidate handling) and Playwright E2E tests (synthetic clipboard image paste, drag-and-drop file upload, and Lightbox open/keyboard-nav/close/download) pass.
