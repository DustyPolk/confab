import { expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no socket in this test"); } }));

import { API_ROUTES } from "../../../src/worker/app";

it("skips the Origin check only for what tools post to", () => {
  expect(
    API_ROUTES.filter(({ auth }) => auth === "webhook").map(({ method, path }) => `${method} ${path}`),
    "These routes answer requests from any website (rule S8, ADR-0015). A new one needs the maintainer's approval.",
  ).toEqual(["POST /api/hooks/:token"]);
});
