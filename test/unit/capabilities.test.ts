import { describe, expect, it } from "vitest";

import { deriveCapabilities } from "../../src/shared/api";

describe("deriveCapabilities", () => {
  it("grants every Workspace and moderation capability to Admins", () => {
    expect(deriveCapabilities("admin")).toEqual({
      manageWorkspace: true,
      manageInvites: true,
      manageMembers: true,
      moderatePublicChannels: true,
      createChannels: true,
      joinPublicChannels: true,
      startDirectMessages: true,
      manageOwnProfile: true,
    });
  });

  it("limits Members to ordinary participation capabilities", () => {
    expect(deriveCapabilities("member")).toEqual({
      manageWorkspace: false,
      manageInvites: false,
      manageMembers: false,
      moderatePublicChannels: false,
      createChannels: true,
      joinPublicChannels: true,
      startDirectMessages: true,
      manageOwnProfile: true,
    });
  });
});
