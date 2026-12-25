import { describe, it } from "vitest";

import { expectIdenticalPagination } from "./search-index-fixture";

describe("Migration 18 search index: differential check against the Migration 16 index", () => {
  it("returns identical paginated results for every Member, query, page size, and routing (seeds 5 and 6)", () => {
    expectIdenticalPagination([5, 6]);
  }, 300_000);
});
