import { describe, expect, it } from "vitest";

import { validateNoteInput } from "../../src/shared/notes";
import { validateCreateTaskInput, validateProjectInput, validateUpdateTaskInput } from "../../src/shared/projects";
import { validateWhiteboardInput } from "../../src/shared/whiteboards";
import { draftTaskFrom } from "../../src/web/task-draft";

const NAMES = [
  ["Project name", (name: string) => validateProjectInput({ name }), "name"],
  ["Task title", (title: string) => validateCreateTaskInput({ title }), "title"],
  ["changed Task title", (title: string) => validateUpdateTaskInput({ title }), "title"],
  ["Whiteboard name", (name: string) => validateWhiteboardInput({ name }), "name"],
  ["Note name", (name: string) => validateNoteInput({ name }), "name"],
] as const;

describe.each(NAMES)("a %s", (_label, validate, field) => {
  // SQLite's length() stops at a NUL, so the database refused the first of these with an error.
  it.each(["\u0000", "\u0000Plan", "Pl\u0000an", "Pl\u0007an", "Pl\u009fan"])("refuses the control character in %j", (value) => {
    expect(validate(value)).toEqual({
      ok: false,
      fields: { [field]: expect.stringContaining("must not contain control characters") },
    });
  });

  it("still turns tabs and line breaks into spaces", () => {
    expect(validate("  Launch\t\nplan ")).toMatchObject({ ok: true, values: { [field]: "Launch plan" } });
  });
});

it("a Task made from a Message leaves out control characters, which its author can't see", () => {
  const { title } = draftTaskFrom({ body: "Fix\u0000 the\u0007build", attachments: [] });
  expect(validateCreateTaskInput({ title })).toMatchObject({ ok: true, values: { title: "Fix the build" } });
});
