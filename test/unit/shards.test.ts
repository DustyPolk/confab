import { expect, it } from "vitest";

import { SLOW_FILES, splitIntoShards } from "../shards";

// A file in no shard would never run on CI, and nothing would say so.
it.each([1, 2, 4, 7])("each test file is in exactly one of %i shards, in whatever order they are listed", (count) => {
  const files = [...Object.keys(SLOW_FILES), ...Array.from({ length: 97 }, (_, index) => `test/unit/${index}.test.ts`)];
  const shards = splitIntoShards(files, count);
  expect(shards).toHaveLength(count);
  expect(shards.flat().sort()).toEqual([...files].sort());
  expect(splitIntoShards([...files].reverse(), count)).toEqual(shards);
});
