import { isBot } from "../../../shared/bots";
import type { MemberAdminCapabilities } from "../../member-capabilities";
import { action, composeItems, SEPARATOR } from "../items";
import type { ContextMenuItem } from "../types";

export interface MemberAdminMenuContext {
  capabilities: MemberAdminCapabilities;
  actions: {
    promote: () => void;
    demote: () => void;
    deactivate: () => void;
    reactivate: () => void;
  };
}

export interface MemberMenuContext {
  /** Whose menu it is; a DM with a bot is never offered. */
  memberId: string;
  /** The viewing Member; a DM with yourself is not offered. */
  isSelf: boolean;
  /** False where the surrounding view cannot open a DM. */
  canMessage: boolean;
  /** Present only on the Admin members page for an active Admin viewer. */
  admin?: MemberAdminMenuContext;
  actions: {
    message: () => void;
    copyHandle: () => void;
  };
}

/** Context menu for a Member's avatar, name, or mention chip, plus Admin actions on the members page. */
export function buildMemberMenu(context: MemberMenuContext): ContextMenuItem[] {
  const { actions, admin } = context;
  return composeItems([
    context.canMessage &&
      !context.isSelf &&
      !isBot(context.memberId) &&
      action("message-member", "Message", actions.message, { icon: "message" }),
    action("copy-handle", "Copy handle", actions.copyHandle, { icon: "at-sign" }),
    admin !== undefined && SEPARATOR,
    admin?.capabilities.canPromote === true &&
      action("promote-admin", "Promote to Admin", admin.actions.promote, { icon: "shield" }),
    admin?.capabilities.canDemote === true &&
      action("demote-member", "Demote to Member", admin.actions.demote, { icon: "user" }),
    admin?.capabilities.canDeactivate === true &&
      action("deactivate-member", "Deactivate", admin.actions.deactivate, {
        icon: "log-out",
        danger: true,
      }),
    admin?.capabilities.canReactivate === true &&
      action("reactivate-member", "Reactivate", admin.actions.reactivate, { icon: "check" }),
  ]);
}
