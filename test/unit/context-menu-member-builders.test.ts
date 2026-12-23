import { describe, expect, it, vi } from "vitest";

import { itemIds } from "../../src/web/context-menu/items";
import { buildMemberMenu } from "../../src/web/context-menu/menus/member";
import { isLastActiveAdmin, memberAdminCapabilities } from "../../src/web/member-capabilities";

const noop = vi.fn();
const adminActions = { promote: noop, demote: noop, deactivate: noop, reactivate: noop };
const actions = { message: noop, copyHandle: noop };
const memberId = "usr_alice";

describe("memberAdminCapabilities", () => {
  it("lets an Admin promote a Member and deactivate an active one", () => {
    expect(memberAdminCapabilities({ role: "member", status: "active" }, 2)).toEqual({
      canPromote: true,
      canDemote: false,
      canDeactivate: true,
      canReactivate: false,
    });
  });

  it("offers reactivation for a deactivated Member", () => {
    expect(memberAdminCapabilities({ role: "member", status: "deactivated" }, 1)).toEqual({
      canPromote: true,
      canDemote: false,
      canDeactivate: false,
      canReactivate: true,
    });
  });

  it("withholds demote and deactivate for the last active Admin, which the server refuses", () => {
    const last = { role: "admin", status: "active" } as const;
    expect(isLastActiveAdmin(last, 1)).toBe(true);
    expect(memberAdminCapabilities(last, 1)).toMatchObject({
      canDemote: false,
      canDeactivate: false,
    });
    expect(memberAdminCapabilities(last, 2)).toMatchObject({ canDemote: true, canDeactivate: true });
  });
});

describe("buildMemberMenu", () => {
  it("offers Message and Copy handle for another Member outside the admin page", () => {
    expect(itemIds(buildMemberMenu({ memberId, isSelf: false, canMessage: true, actions }))).toEqual([
      "message-member",
      "copy-handle",
    ]);
  });

  it("never offers a DM with yourself or where DMs cannot open", () => {
    expect(itemIds(buildMemberMenu({ memberId, isSelf: true, canMessage: true, actions }))).toEqual([
      "copy-handle",
    ]);
    expect(itemIds(buildMemberMenu({ memberId, isSelf: false, canMessage: false, actions }))).toEqual([
      "copy-handle",
    ]);
  });

  it("never offers a DM with a bot", () => {
    const menu = buildMemberMenu({ memberId: "bot_deploys", isSelf: false, canMessage: true, actions });
    expect(itemIds(menu)).toEqual(["copy-handle"]);
  });

  it("adds the Admin role and status actions on the members page", () => {
    const ids = itemIds(
      buildMemberMenu({
        memberId,
        isSelf: false,
        canMessage: true,
        actions,
        admin: {
          capabilities: memberAdminCapabilities({ role: "member", status: "active" }, 2),
          actions: adminActions,
        },
      }),
    );
    expect(ids).toEqual(["message-member", "copy-handle", "promote-admin", "deactivate-member"]);
  });

  it("offers no destructive Admin action for the last active Admin", () => {
    const ids = itemIds(
      buildMemberMenu({
        memberId,
        isSelf: true,
        canMessage: true,
        actions,
        admin: {
          capabilities: memberAdminCapabilities({ role: "admin", status: "active" }, 1),
          actions: adminActions,
        },
      }),
    );
    expect(ids).toEqual(["copy-handle"]);
  });
});
