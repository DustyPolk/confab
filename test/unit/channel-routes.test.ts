import { describe, expect, it } from "vitest";

import {
  CHANNEL_DIRECTORY_PATH,
  channelPath,
  parseChannelPath,
} from "../../src/shared/channel-routes";

describe("Channel SPA routes", () => {
  it("builds Channel paths from immutable slugs and exposes the directory path", () => {
    expect(CHANNEL_DIRECTORY_PATH).toBe("/channels");
    expect(channelPath("general")).toBe("/channels/general");
    expect(channelPath("project-updates")).toBe("/channels/project-updates");
  });

  it("parses only a single valid Channel slug segment", () => {
    expect(parseChannelPath("/channels/general")).toBe("general");
    expect(parseChannelPath("/channels/project-updates")).toBe("project-updates");
    expect(parseChannelPath("/channels/a")).toBe("a");
    expect(parseChannelPath("/channels/a%2Db")).toBe("a-b");

    for (const pathname of [
      "/",
      "/channels",
      "/channels/",
      "/channels/general/threads/42",
      "/channels/a/b",
      "/channels/Bad_Slug",
      "/channels/has%20space",
      "/channels/%E0%A4%A",
      `/channels/${"x".repeat(51)}`,
      "/admin/members",
    ]) {
      expect(parseChannelPath(pathname), pathname).toBeNull();
    }
  });
});
