import { describe, expect, it } from "vitest";

import { previewSize, shownSize } from "../../src/web/photo-preview-size";

describe("the preview of a photo", () => {
  it.each([
    [{ width: 4032, height: 3024 }, { width: 747, height: 560 }, { width: 374, height: 280 }],
    [{ width: 3024, height: 4032 }, { width: 420, height: 560 }, { width: 210, height: 280 }],
    [{ width: 8000, height: 400 }, { width: 800, height: 40 }, { width: 400, height: 20 }],
    [{ width: 300, height: 200 }, { width: 300, height: 200 }, { width: 300, height: 200 }],
    [{ width: 30_000, height: 1 }, { width: 800, height: 1 }, { width: 400, height: 1 }],
  ])("of %o is %o, shown at %o", (photo, preview, shown) => {
    expect(previewSize(photo)).toEqual(preview);
    expect(shownSize(preview)).toEqual(shown);
  });
});
