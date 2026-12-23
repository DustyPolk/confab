/** What a new Task starts with when it is made from a Message. */
import type { Message } from "../shared/api";
import { markdownToText } from "../shared/markdown";
import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from "../shared/projects";

export interface TaskDraft {
  title: string;
  description: string;
  /** The Message is longer than a description can be. */
  shortened: boolean;
}

/** Limits count characters as the server does, so that an emoji is never cut in half. */
function cut(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("").trim();
}

export function draftTaskFrom({ body, attachments }: Pick<Message, "body" | "attachments">): TaskDraft {
  const firstLine = markdownToText(body)
    .split("\n")
    .map((line) => line.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .find((line) => line !== "");
  const text = body.trim();
  return {
    title: cut(firstLine ?? attachments[0]?.filename ?? "", TASK_TITLE_MAX_LENGTH),
    description: cut(text, TASK_DESCRIPTION_MAX_LENGTH),
    shortened: Array.from(text).length > TASK_DESCRIPTION_MAX_LENGTH,
  };
}
