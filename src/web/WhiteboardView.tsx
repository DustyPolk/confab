import { lazy, useEffect, useState } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { WHITEBOARD_NAME_MAX_LENGTH } from "../shared/whiteboards";
import { ContentFrame } from "./ContentFrame";
import type { SyncStatus } from "./content-sync";
import { WhiteboardIcon } from "./Icons";
import { useRealtime } from "./realtime";
import { channelWhiteboardsPath } from "./router";
import type { ChannelContentHandlers } from "./use-live-resource";
import { useOpenWhiteboard } from "./use-whiteboards";
import { deleteWhiteboard, renameWhiteboard } from "./whiteboards-api";

declare global {
  interface Window {
    /** Where Excalidraw loads its fonts from. */
    EXCALIDRAW_ASSET_PATH?: string;
  }
}

const WhiteboardCanvas = lazy(() => {
  // Read when the editor's module runs, so it has to be set before the import.
  window.EXCALIDRAW_ASSET_PATH = __EXCALIDRAW_ASSET_PATH__;
  return import("./WhiteboardCanvas");
});

/** Follows the theme that the app has applied to the document. */
function useAppliedTheme(): "light" | "dark" {
  const read = (): "light" | "dark" =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

export interface WhiteboardViewProps extends ChannelContentHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  members: readonly MemberDirectoryEntry[] | null;
  whiteboardId: string;
  onNavigate: (path: string) => void;
}

/** One open Whiteboard: its name, whether it is saved, and the editor. */
export function WhiteboardView({
  channel,
  session,
  members,
  whiteboardId,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: WhiteboardViewProps): React.JSX.Element {
  const open = useOpenWhiteboard(whiteboardId, { onSignedOut, onAccessLost });
  const { reconnectCount } = useRealtime();
  const theme = useAppliedTheme();
  const [status, setStatus] = useState<SyncStatus>({ kind: "saved" });
  const { item: whiteboard, loaded: drawing } = open;

  return (
    <ContentFrame
      noun="whiteboard"
      icon={<WhiteboardIcon size={18} className="project-icon" />}
      channel={channel}
      session={session}
      members={members}
      listPath={channelWhiteboardsPath(channel.slug)}
      item={whiteboard}
      gone={open.gone}
      error={open.error}
      onRetry={open.retry}
      status={status}
      nameMaxLength={WHITEBOARD_NAME_MAX_LENGTH}
      loses="everything on it"
      onRename={async (name) => {
        open.received((await renameWhiteboard(whiteboardId, name)).whiteboard);
      }}
      onDelete={async () => {
        await deleteWhiteboard(whiteboardId);
      }}
      onNavigate={onNavigate}
      onSignedOut={onSignedOut}
    >
      {whiteboard === null || drawing === null
        ? null
        : () => (
            <div className="whiteboard-canvas">
              <WhiteboardCanvas
                drawing={drawing}
                whiteboard={whiteboard}
                theme={theme}
                reconnectCount={reconnectCount}
                onStatus={setStatus}
                onReceived={open.received}
                onLost={open.lost}
              />
            </div>
          )}
    </ContentFrame>
  );
}
