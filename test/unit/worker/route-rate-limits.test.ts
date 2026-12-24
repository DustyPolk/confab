import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no socket in this test"); } }));

import { API_ROUTES } from "../../../src/worker/app";
import { BACKUP_STATUS_POST_PATH } from "../../../src/worker/routes/backup-status";
import { isSafeHttpMethod } from "../../../src/worker/router";
import { HOW_TO_FIX, WRITE_ROUTES } from "../../harness/write-routes";

const changing = [
  ...API_ROUTES.filter(
    ({ method, path }) =>
      !isSafeHttpMethod(method) ||
      path.split("/").includes("search") ||
      path === "/api/threads" ||
      path.startsWith("/api/later") ||
      path.startsWith("/api/scheduled-messages"),
  ).map(({ method, path }) => `${method} ${path}`),
  // Handled ahead of the route table (`handleRequest` in src/worker/app.ts).
  `POST ${BACKUP_STATUS_POST_PATH}`,
];

describe("rate limits in the route table", () => {
  it("has a limit, or a written reason for none, for every route that changes something or searches", () => {
    const missing = changing.filter((route) => !(route in WRITE_ROUTES));
    expect(
      missing,
      `These routes change something or search, but nothing shows that they have a rate limit (rule S9): ${missing.join(", ")}\n${HOW_TO_FIX}\n`,
    ).toEqual([]);
  });

  it("lists no route that is gone", () => {
    const gone = Object.keys(WRITE_ROUTES).filter((route) => !changing.includes(route));
    expect(
      gone,
      `Remove or rename these in WRITE_ROUTES in test/harness/write-routes.ts, no such route exists: ${gone.join(", ")}`,
    ).toEqual([]);
  });

  it("lets only signing out go without a limit", () => {
    const unlimited = Object.keys(WRITE_ROUTES).filter((route) => "noLimitBecause" in WRITE_ROUTES[route]!);
    expect(
      unlimited,
      "A route without a limit is an exception to rule S9. If the maintainer approved this one, add it here.",
    ).toEqual(["POST /api/auth/logout"]);
  });
});
