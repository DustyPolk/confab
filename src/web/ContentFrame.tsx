import { Component, Suspense, useEffect, useState, type ReactNode } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  MemberDirectoryEntry,
  MessageAuthor,
} from "../shared/api";
import { ApiRequestError, fetchChannelMembers } from "./api";
import { ContentHeading, type ContentNoun } from "./ContentHeading";
import type { SyncStatus } from "./content-sync";
import { ChevronLeftIcon } from "./Icons";
import { handleSpaLinkClick } from "./router";

/** Keeps a failure inside the editor from taking the rest of the app down. */
class EditorBoundary extends Component<
  { noun: ContentNoun; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? (
      <div className={`${this.props.noun}-message`}>
        <div className="alert alert--error" role="alert">
          The {this.props.noun} editor stopped working. Reload the page to open it again.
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

/** Runs a change that belongs to the frame, and resolves whether it worked. */
export type Attempt = (work: () => Promise<void>) => Promise<boolean>;

export interface ContentFrameProps {
  noun: Exclude<ContentNoun, "project">;
  icon: ReactNode;
  channel: ChannelSummary;
  session: AuthSessionResponse;
  listPath: string;
  /** Null while loading. */
  item: { name: string; createdBy: MessageAuthor } | null;
  gone: boolean;
  error: string | null;
  onRetry: () => void;
  status: SyncStatus;
  nameMaxLength: number;
  /** What else goes when it is deleted. */
  loses: string;
  /** Left out when the name is edited elsewhere. */
  onRename?: (name: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
  /** The editor, or null until there is something to edit. */
  children: ((attempt: Attempt) => ReactNode) | null;
}

/** One open Whiteboard or Note: its name, whether it is saved, and the editor. */
export function ContentFrame({
  noun,
  icon,
  channel,
  session,
  listPath,
  item,
  gone,
  error,
  onRetry,
  status,
  nameMaxLength,
  loses,
  onRename,
  onDelete,
  onNavigate,
  onSignedOut,
  children,
}: ContentFrameProps): React.JSX.Element {
  const [actionError, setActionError] = useState<string | null>(null);
  const [members, setMembers] = useState<readonly MemberDirectoryEntry[]>([]);

  // Only decides whether to offer deletion, so a failure just leaves it out.
  useEffect(() => {
    const controller = new AbortController();
    fetchChannelMembers(channel.id, controller.signal)
      .then((result) => setMembers(result.members))
      .catch(() => undefined);
    return () => controller.abort();
  }, [channel.id]);

  const attempt: Attempt = async (work) => {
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
  };

  const canDelete =
    item !== null &&
    (item.createdBy.id === session.user.id ||
      (channel.visibility === "public" && session.membership.role === "admin") ||
      (members.length > 0 && !members.some((member) => member.id === item.createdBy.id)));
  const loading = (
    <p className={`muted ${noun}-message`} role="status">
      Loading {noun}…
    </p>
  );

  return (
    <section
      className={noun}
      aria-label={noun === "note" ? "Note" : "Whiteboard"}
      data-testid={`${noun}-view`}
    >
      <div className={`${noun}-head`}>
        <a
          className="project-back"
          href={listPath}
          onClick={(event) => handleSpaLinkClick(event, listPath, onNavigate)}
        >
          <ChevronLeftIcon size={14} />
          <span>All {noun}s</span>
        </a>
        {item !== null && !gone ? (
          <>
            <ContentHeading
              noun={noun}
              icon={icon}
              name={item.name}
              maxLength={nameMaxLength}
              loses={loses}
              canDelete={canDelete}
              onRename={
                onRename === undefined ? undefined : (name) => attempt(() => onRename(name))
              }
              onDelete={() =>
                attempt(async () => {
                  await onDelete();
                  onNavigate(listPath);
                })
              }
            />
            <p
              className={`${noun}-status ${noun}-status--${status.kind}`}
              role="status"
              data-testid={`${noun}-status`}
            >
              {statusText(status)}
            </p>
          </>
        ) : null}
      </div>
      {actionError !== null ? (
        <div className={`alert alert--error ${noun}-alert`} role="alert">
          {actionError}
        </div>
      ) : null}
      {gone ? (
        <div className={`${noun}-message`}>
          <p className="empty-title">This {noun} is not available</p>
          <p className="muted">It was deleted, or the link is wrong.</p>
        </div>
      ) : children !== null ? (
        <EditorBoundary noun={noun}>
          <Suspense fallback={loading}>{children(attempt)}</Suspense>
        </EditorBoundary>
      ) : error !== null ? (
        <div className={`${noun}-message`}>
          <div className="alert alert--error" role="alert">
            {error}
          </div>
          <button type="button" className="button button--ghost" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : (
        loading
      )}
    </section>
  );
}
