import { expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no socket in this test"); } }));

import { API_ROUTES } from "../../../src/worker/app";

it("takes a bot's key only on the routes of bots' programs", () => {
  expect(
    API_ROUTES.filter(({ auth }) => auth === "bot").map(({ method, path }) => `${method} ${path}`),
    "These routes answer requests from any website that holds a bot's key (rule S8, ADR-0016). A new one needs the maintainer's approval.",
  ).toEqual([
    "GET /api/bot/channels",
    "POST /api/bot/updates",
    "GET /api/bot/messages/:messageId/thread",
    "POST /api/bot/channels/:channelId/messages",
    "POST /api/bot/messages/:messageId/replies",
    "POST /api/bot/messages/:messageId/reactions",
    "DELETE /api/bot/messages/:messageId/reactions/:emoji",
  ]);
});
