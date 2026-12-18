# 04: Composer Clipboard Paste, Drag-and-Drop Uploads & Image Lightbox

**What to build:** Upgrade Channel, DM, and Thread Reply composers to accept clipboard image paste and drag-and-drop file uploads through the existing Attachment pipeline, and add a keyboard-accessible full-size Image Lightbox modal when clicking inline raster image Attachments.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Pasting an image from the clipboard (`Ctrl/Cmd+V`) into any Channel, DM, or Thread Reply composer extracts the image file, assigns a clean deterministic filename (`pasted-image-YYYYMMDD-HHMMSS.<ext>`) when missing or generic, and uploads it via the existing Attachment draft/upload flow while keeping normal text paste unaffected.
- [x] Dragging and dropping one or more files onto any Channel, DM, or Thread Reply composer area displays a clear visual drop-target overlay and queues dropped files through the existing 25 MB / 10-file Attachment validation and upload flow.
- [x] Clicking any loaded inline raster image Attachment in a Conversation timeline or Thread panel opens a keyboard-accessible `ImageLightbox` modal displaying the full image (via the existing authenticated `/api/attachments/:id` URL, requiring zero CSP changes), filename and size metadata, and a direct Download link.
- [x] The Lightbox modal supports `Escape`, backdrop click, and Close button to dismiss, plus `ArrowLeft` / `ArrowRight` and previous/next controls when a Message has multiple inline image Attachments, and restores focus cleanly on close.
- [x] Unit tests (pasted filename generation & candidate handling) and Playwright E2E tests (synthetic clipboard image paste, drag-and-drop file upload, and Lightbox open/keyboard-nav/close/download) pass.

## Comments

- Implemented on `ticket/v02-04` (`87e72a4`), merged into `integration/v02-daily-driver` via `d72224a`, and eliminated optimistic-send test race in `test/browser/attachments.spec.ts`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
