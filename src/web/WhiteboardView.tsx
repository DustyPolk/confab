import { Component, Suspense, lazy, useEffect, useState, type ReactNode } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { WHITEBOARD_NAME_MAX_LENGTH } from "../shared/whiteboards";
import { ApiRequestError, fetchChannelMembers } from "./api";
import { ContentHeading } from "./ContentHeading";
import { ChevronLeftIcon, WhiteboardIcon } from "./Icons";
import { useRealtime } from "./realtime";
import { channelWhiteboardsPath, handleSpaLinkClick } from "./router";
import type { ChannelContentHandlers } from "./use-live-resource";
import { useOpenWhiteboard } from "./use-whiteboards";
import type { SyncStatus } from "./whiteboard-sync";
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

/** Keeps a failure inside the editor from taking the rest of the app down. */
class CanvasBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? (
      <div className="whiteboard-message">
        <div className="alert alert--error" role="alert">
          The whiteboard editor stopped working. Reload the page to open it again.
        </div>
        <button
          type="button"
          className="button button--ghost"
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}

function statusText(status: SyncStatus): string {
  switch (status.kind) {
    case "saved":
      return "Saved";
    case "saving":
      return "Saving…";
    case "retrying":
      return "Not saved yet. Trying again…";
    case "refused":
      return `Not saved. ${status.message}`;
  }
}

export interface WhiteboardViewProps extends ChannelContentHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  whiteboardId: string;
  onNavigate: (path: string) => void;
}

/** One open Whiteboard: its name, whether it is saved, and the editor. */
export function WhiteboardView({
  channel,
  session,
  whiteboardId,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: WhiteboardViewProps): React.JSX.Element {
  const open = useOpenWhiteboard(whiteboardId, { onSignedOut, onAccessLost });
  const { reconnectCount } = useRealtime();
  const theme = useAppliedTheme();
  const [status, setStatus] = useState<SyncStatus>({ kind: "saved" });
  const [actionError, setActionError] = useState<string | null>(null);
  const [members, setMembers] = useState<readonly MemberDirectoryEntry[]>([]);
  const listPath = channelWhiteboardsPath(channel.slug);

  // Only decides whether to offer deletion, so a failure just leaves it out.
  useEffect(() => {
    const controller = new AbortController();
    fetchChannelMembers(channel.id, controller.signal)
      .then((result) => setMembers(result.members))
      .catch(() => undefined);
    return () => controller.abort();
  }, [channel.id]);

  async function attempt(work: () => Promise<void>): Promise<boolean> {
    setActionError(null);
    try {
      await work();
      return true;
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return false;
      }
      setActionError(
        caught instanceof ApiRequestError
          ? (Object.values(caught.fields ?? {})[0] ?? caught.message)
          : "Could not save that change. Please try again.",
      );
      return false;
    }
  }

  const { whiteboard, drawing } = open;
  const canDelete =
    whiteboard !== null &&
    (whiteboard.createdBy.id === session.user.id ||
      (channel.visibility === "public" && session.membership.role === "admin") ||
      (members.length > 0 && !members.some((member) => member.id === whiteboard.createdBy.id)));
  const loading = (
    <p className="muted whiteboard-message" role="status">
      Loading whiteboard…
    </p>
  );

  return (
    <section className="whiteboard" aria-label="Whiteboard" data-testid="whiteboard-view">
      <div className="whiteboard-head">
        <a
          className="project-back"
          href={listPath}
          onClick={(event) => handleSpaLinkClick(event, listPath, onNavigate)}
        >
          <ChevronLeftIcon size={14} />
          <span>All whiteboards</span>
        </a>
        {whiteboard !== null && !open.gone ? (
          <>
            <ContentHeading
              noun="whiteboard"
              icon={<WhiteboardIcon size={18} className="project-icon" />}
              name={whiteboard.name}
              maxLength={WHITEBOARD_NAME_MAX_LENGTH}
              loses="everything on it"
              canDelete={canDelete}
              onRename={(name) =>
                attempt(async () => {
                  open.received((await renameWhiteboard(whiteboardId, name)).whiteboard);
                })
              }
              onDelete={() =>
                attempt(async () => {
                  await deleteWhiteboard(whiteboardId);
                  onNavigate(listPath);
                })
              }
            />
            <p
              className={`whiteboard-status whiteboard-status--${status.kind}`}
              role="status"
              data-testid="whiteboard-status"
            >
              {statusText(status)}
            </p>
          </>
        ) : null}
      </div>
      {actionError !== null ? (
        <div className="alert alert--error whiteboard-alert" role="alert">
          {actionError}
        </div>
      ) : null}
      {open.gone ? (
        <div className="whiteboard-message">
          <p className="empty-title">This whiteboard is not available</p>
          <p className="muted">It was deleted, or the link is wrong.</p>
        </div>
      ) : whiteboard !== null && drawing !== null ? (
        <div className="whiteboard-canvas">
          <CanvasBoundary>
            <Suspense fallback={loading}>
              <WhiteboardCanvas
                drawing={drawing}
                whiteboard={whiteboard}
                theme={theme}
                reconnectCount={reconnectCount}
                onStatus={setStatus}
                onReceived={open.received}
                onLost={open.lost}
              />
            </Suspense>
          </CanvasBoundary>
        </div>
      ) : open.error !== null ? (
        <div className="whiteboard-message">
          <div className="alert alert--error" role="alert">
            {open.error}
          </div>
          <button type="button" className="button button--ghost" onClick={open.retry}>
            Try again
          </button>
        </div>
      ) : (
        loading
      )}
    </section>
  );
}
