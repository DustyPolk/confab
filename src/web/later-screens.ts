/**
 * The screens that Confab doesn't start with. Their code is loaded once the first
 * screen shows and the browser has nothing else to do.
 */
import type { AuthSessionResponse } from "../shared/api";
import { laterScreen } from "./later-screen";

export const AdminInvitesPage = laterScreen(() =>
  import("./AdminInvitesPage").then((module) => module.AdminInvitesPage),
);
export const AdminMembersPage = laterScreen(() =>
  import("./AdminMembersPage").then((module) => module.AdminMembersPage),
);
export const AdminWorkspacePage = laterScreen(() =>
  import("./AdminWorkspacePage").then((module) => module.AdminWorkspacePage),
);
export const BotsPanel = laterScreen(() =>
  import("./BotsPanel").then((module) => module.BotsPanel),
);
export const ChannelDirectoryPage = laterScreen(() =>
  import("./ChannelDirectoryPage").then((module) => module.ChannelDirectoryPage),
);
export const ChannelNotes = laterScreen(() =>
  import("./ChannelNotes").then((module) => module.ChannelNotes),
);
export const ChannelProjects = laterScreen(() =>
  import("./ChannelProjects").then((module) => module.ChannelProjects),
);
export const ChannelWhiteboards = laterScreen(() =>
  import("./ChannelWhiteboards").then((module) => module.ChannelWhiteboards),
);
export const CreateTaskForm = laterScreen(() =>
  import("./CreateTaskForm").then((module) => module.CreateTaskForm),
);
export const CustomEmojiPage = laterScreen(() =>
  import("./CustomEmojiPage").then((module) => module.CustomEmojiPage),
);
export const LaterListPage = laterScreen(() =>
  import("./LaterListPage").then((module) => module.LaterListPage),
);
export const MentionsPage = laterScreen(() =>
  import("./MentionsPage").then((module) => module.MentionsPage),
);
export const NewDirectMessagePage = laterScreen(() =>
  import("./NewDirectMessagePage").then((module) => module.NewDirectMessagePage),
);
export const QuietHoursSetting = laterScreen(() =>
  import("./QuietHoursSetting").then((module) => module.QuietHoursSetting),
);
export const ScheduledMessagesPage = laterScreen(() =>
  import("./ScheduledMessagesPage").then((module) => module.ScheduledMessagesPage),
);
export const SearchPage = laterScreen(() =>
  import("./SearchPage").then((module) => module.SearchPage),
);
export const ThreadsPage = laterScreen(() =>
  import("./ThreadsPage").then((module) => module.ThreadsPage),
);
export const TwoFactorSettings = laterScreen(() =>
  import("./TwoFactorSettings").then((module) => module.TwoFactorSettings),
);

type Capabilities = Pick<
  AuthSessionResponse["capabilities"],
  "manageInvites" | "manageMembers" | "manageWorkspace"
>;

/** Resolves when the browser is idle. Safari can't tell, so there it is a moment later. */
function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => resolve(), { timeout: 5_000 });
    } else {
      setTimeout(resolve, 200);
    }
  });
}

/** Loads the screens this Member can open, one at a time. */
export async function loadLaterScreens(
  { manageInvites, manageMembers, manageWorkspace }: Capabilities,
  signal: AbortSignal,
): Promise<void> {
  const screens = [
    SearchPage,
    ThreadsPage,
    MentionsPage,
    LaterListPage,
    ScheduledMessagesPage,
    NewDirectMessagePage,
    ChannelDirectoryPage,
    ChannelProjects,
    CreateTaskForm,
    ChannelNotes,
    ChannelWhiteboards,
    TwoFactorSettings,
    BotsPanel,
    CustomEmojiPage,
    ...(manageMembers ? [AdminMembersPage] : []),
    ...(manageInvites ? [AdminInvitesPage] : []),
    ...(manageWorkspace ? [AdminWorkspacePage] : []),
  ];
  for (const screen of screens) {
    await idle();
    if (signal.aborted) {
      return;
    }
    // A screen that is opened without its code tries again, and says so when it can't.
    await screen.load().catch(() => undefined);
  }
}
