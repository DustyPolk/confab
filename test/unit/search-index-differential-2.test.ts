import { describe, it } from "vitest";

import { expectIdenticalPagination } from "./search-index-fixture";

describe("Migration 18 search index: differential check against the Migration 16 index", () => {
  it("returns identical paginated results for every Member, query, page size, and routing (seeds 3 and 4)", () => {
    expectIdenticalPagination([3, 4]);
  }, 300_000);
});
