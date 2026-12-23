import { describe, expect, it } from "vitest";

import type { Attachment } from "../../src/shared/api";
import { draftTaskFrom } from "../../src/web/task-draft";

const file = (filename: string) => ({ filename }) as Attachment;
const draft = (body: string, ...attachments: Attachment[]) => draftTaskFrom({ body, attachments });

describe("draftTaskFrom", () => {
  it("takes the first line without Markdown as the title, and the whole text as the description", () => {
    const body = "**Fix** the `login`   page\n\n- [docs](https://example.test)";
    expect(draft(body)).toEqual({ title: "Fix the login page", description: body, shortened: false });
  });

  it("names a Task after the first file when there is no text", () => {
    expect(draft("", file("plan.pdf"), file("b.png"))).toEqual({
      title: "plan.pdf",
      description: "",
      shortened: false,
    });
    expect(draft("Look", file("plan.pdf")).title).toBe("Look");
  });

  it("cuts to what a Task can hold, without splitting an emoji, and says so", () => {
    const { title, description, shortened } = draft("🎉".repeat(2_001));
    expect(title).toBe("🎉".repeat(200));
    expect(description).toBe("🎉".repeat(2_000));
    expect(shortened).toBe(true);
    expect(draft("a".repeat(2_000)).shortened).toBe(false);
  });
});
