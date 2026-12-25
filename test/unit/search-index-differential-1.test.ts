import { describe, it } from "vitest";

import { expectIdenticalPagination } from "./search-index-fixture";

describe("Migration 18 search index: differential check against the Migration 16 index", () => {
  it("returns identical paginated results for every Member, query, page size, and routing (seeds 1 and 2)", () => {
    expectIdenticalPagination([1, 2]);
  }, 300_000);
});
