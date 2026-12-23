import { expect, it } from "vitest";

import type { Message } from "../../src/shared/api";
import { formatMessageAlert } from "../../src/shared/message-alert";

it("says in an alert that a Message is a bot's, and leaves its links' addresses out", () => {
  const message = {
    author: { id: "bot_1", displayName: "Deploys" },
    body: "[Build 12](https://ci.example/12) passed",
    rootMessageId: null,
    attachments: [],
  };
  const conversation = { id: "c", kind: "channel", channel: { slug: "dev", isGeneral: false }, dm: null } as const;
  expect(formatMessageAlert(conversation, message as unknown as Message)).toEqual({
    title: "#dev",
    body: "Deploys (bot): Build 12 passed",
  });
});
