import { useCallback, useEffect, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
} from "../shared/api";
import { ApiRequestError, fetchChannels, joinChannel, leaveChannel } from "./api";
import { ChannelMembersPanel } from "./ChannelMembersPanel";
import { ConversationTimeline } from "./ConversationTimeline";
import { CHANNEL_DIRECTORY_PATH, handleSpaLinkClick } from "./router";

interface ChannelPageProps {
  session: AuthSessionResponse;
  /** Immutable Channel slug from the route; `general` for the home route. */
  slug: string;
  /** Sidebar summaries for the acting Member; null while loading. */
  conversations: ConversationSummary[] | null;
  conversationsError: string | null;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Reports updated Conversation read state so the sidebar badge clears. */
  onConversationReadState?: (state: ConversationReadState) => void;
  /** Thread root from a `?thread=` deep link; opens the Thread panel on load. */
  initialThreadRootId?: string | null;
  /** Mirrors Thread open/close into the `?thread=` route query. */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

function channelSubtitle(channel: ChannelSummary, workspaceName: string): string {
  if (channel.isGeneral) {
    return `The shared Channel for everyone in ${workspaceName}.`;
  }
  if (channel.visibility === "public") {
    return `Public Channel in ${workspaceName}. Anyone in the Workspace can find and join it.`;
  }
  return `Private Channel in ${workspaceName}. Only members can see this Channel and manage its membership.`;
}

/**
 * One Channel view. Joined Channels show their name, Message timeline and
 * composer, and manageable Members. Public Channels the Member has not joined
 * show a join affordance instead of contents, and inaccessible or unknown
 * Channels show one generic denied state. Private Channel existence,
 * membership, and contents are never revealed.
 */
export function ChannelPage({
  session,
  slug,
  conversations,
  conversationsError,
  onRefreshConversations,
  onConversationReadState,
  initialThreadRootId = null,
  onThreadRouteChange,
  onNavigate,
  onSignedOut,
}: ChannelPageProps): React.JSX.Element {
  const [directory, setDirectory] = useState<ChannelSummary[] | null>(null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryAttempt, setDirectoryAttempt] = useState(0);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  // The public directory tells a public Channel the Member has not joined
  // apart from an inaccessible or unknown Channel. Private Channels never
  // appear in it, so non-members cannot distinguish them from unknown slugs.
  useEffect(() => {
    const controller = new AbortController();
    setDirectory(null);
    setDirectoryError(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchChannels(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setDirectory(result.channels);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setDirectoryError(error.message);
          return;
        }
        setDirectoryError("Could not load Channels. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [slug, directoryAttempt, onSignedOut]);

  useEffect(() => {
    setJoinError(null);
    setLeaveError(null);
    setJoining(false);
    setLeaving(false);
  }, [slug]);

  const generalChannel = session.generalChannel;
  const conversationChannel =
    conversations?.find(
      (conversation) => conversation.kind === "channel" && conversation.channel?.slug === slug,
    )?.channel ?? null;
  const joinedChannel =
    conversationChannel ??
    (slug === generalChannel.slug && generalChannel.joined ? generalChannel : null);
  const publicChannel = directory?.find((channel) => channel.slug === slug) ?? null;

  const handleAccessLost = useCallback(async (): Promise<void> => {
    await onRefreshConversations();
  }, [onRefreshConversations]);

  const handleSelfRemoved = useCallback(async (): Promise<void> => {
    await onRefreshConversations();
    onNavigate(CHANNEL_DIRECTORY_PATH);
  }, [onNavigate, onRefreshConversations]);

  async function handleJoin(): Promise<void> {
    if (joining || publicChannel === null) {
      return;
    }
    const channel = publicChannel;
    setJoining(true);
    setJoinError(null);
    try {
      const result = await joinChannel(channel.id);
      await onRefreshConversations();
      setDirectory((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === result.channel.id ? result.channel : entry)),
      );
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setJoinError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onRefreshConversations();
        }
        return;
      }
      setJoinError("Could not join the Channel. Please try again.");
    } finally {
      setJoining(false);
    }
  }

  async function handleLeave(): Promise<void> {
    if (leaving || joinedChannel === null) {
      return;
    }
    const channel = joinedChannel;
    setLeaving(true);
    setLeaveError(null);
    try {
      await leaveChannel(channel.id);
      await onRefreshConversations();
      onNavigate(CHANNEL_DIRECTORY_PATH);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setLeaveError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onRefreshConversations();
        }
        return;
      }
      setLeaveError("Could not leave the Channel. Please try again.");
    } finally {
      setLeaving(false);
    }
  }

  function retryLoad(): void {
    setDirectoryAttempt((attempt) => attempt + 1);
    if (conversations === null) {
      void onRefreshConversations();
    }
  }

  if (joinedChannel !== null) {
    return (
      <div className="channel-view">
        <header className="conversation-header">
          <div className="channel-title-row">
            <h2>#{joinedChannel.slug}</h2>
            {joinedChannel.isGeneral ? (
              <span className="status-badge status-badge--active">Default Channel</span>
            ) : (
              <span className={`visibility-badge visibility-badge--${joinedChannel.visibility}`}>
                {joinedChannel.visibility === "public" ? "Public" : "Private"}
              </span>
            )}
          </div>
          <p className="conversation-subtitle">
            {channelSubtitle(joinedChannel, session.workspace.name)}
          </p>
          {!joinedChannel.isGeneral ? (
            <div className="channel-actions">
              <button
                className="button button--ghost"
                type="button"
                disabled={leaving}
                onClick={() => {
                  void handleLeave();
                }}
              >
                {leaving ? "Leaving…" : "Leave Channel"}
              </button>
            </div>
          ) : null}
          {leaveError !== null ? (
            <div className="alert alert--error" role="alert">
              {leaveError}
            </div>
          ) : null}
        </header>

        <ConversationTimeline
          target={{ kind: "conversation", conversationId: joinedChannel.id }}
          session={session}
          canModeratePublicChannel={
            joinedChannel.visibility === "public" && session.membership.role === "admin"
          }
          regionLabel={`#${joinedChannel.slug} Messages`}
          placeholder={`Message #${joinedChannel.slug}`}
          emptyDescription={`Messages posted in #${joinedChannel.slug} will appear here.`}
          onSignedOut={onSignedOut}
          onRefreshConversations={onRefreshConversations}
          onAccessLost={handleAccessLost}
          mentionScope={{ kind: "channel", channelId: joinedChannel.id }}
          onConversationReadState={onConversationReadState}
          initialThreadRootId={initialThreadRootId}
          onThreadRouteChange={onThreadRouteChange}
        />

        <ChannelMembersPanel
          channel={joinedChannel}
          session={session}
          onSignedOut={onSignedOut}
          onSelfRemoved={handleSelfRemoved}
          onAccessLost={handleAccessLost}
        />
      </div>
    );
  }

  if (conversations === null) {
    if (conversationsError === null) {
      return (
        <div className="channel-view">
          <div className="conversation-empty">
            <p className="muted" role="status">
              Loading Channel…
            </p>
          </div>
        </div>
      );
    }
    return (
      <div className="channel-view">
        <header className="conversation-header">
          <h2>Could not load this Channel</h2>
          <p className="conversation-subtitle">
            Channels are unavailable right now. Check your connection and try again.
          </p>
        </header>
        <div className="alert alert--error" role="alert">
          {conversationsError}
        </div>
        <div className="form-actions">
          <button
            className="button button--primary"
            type="button"
            onClick={() => {
              void retryLoad();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (directory === null && directoryError === null) {
    return (
      <div className="channel-view">
        <div className="conversation-empty">
          <p className="muted" role="status">
            Loading Channel…
          </p>
        </div>
      </div>
    );
  }

  if (directoryError !== null) {
    return (
      <div className="channel-view">
        <header className="conversation-header">
          <h2>Could not load this Channel</h2>
          <p className="conversation-subtitle">
            Channels are unavailable right now. Check your connection and try again.
          </p>
        </header>
        <div className="alert alert--error" role="alert">
          {directoryError}
        </div>
        <div className="form-actions">
          <button
            className="button button--primary"
            type="button"
            onClick={() => {
              void retryLoad();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (publicChannel !== null) {
    return (
      <div className="channel-view">
        <header className="conversation-header">
          <div className="channel-title-row">
            <h2>#{publicChannel.slug}</h2>
            <span className="visibility-badge visibility-badge--public">Public</span>
          </div>
          <p className="conversation-subtitle">
            Public Channel in {session.workspace.name}. Join to see its Members and Messages.
          </p>
        </header>
        <section className="channel-join-panel" aria-labelledby="channel-join-heading">
          <h3 id="channel-join-heading">You are not a member of #{publicChannel.slug}</h3>
          <p className="muted">
            Join this public Channel to see its Members and take part in the conversation.
          </p>
          {joinError !== null ? (
            <div className="alert alert--error" role="alert">
              {joinError}
            </div>
          ) : null}
          <div className="form-actions">
            <button
              className="button button--primary"
              type="button"
              disabled={joining}
              onClick={() => {
                void handleJoin();
              }}
            >
              {joining ? "Joining…" : `Join #${publicChannel.slug}`}
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="channel-view">
      <header className="conversation-header">
        <h2>Channel unavailable</h2>
        <p className="conversation-subtitle">
          This Channel does not exist, or you do not have access to it.
        </p>
      </header>
      <section className="channel-denied" aria-label="Channel unavailable">
        <p className="empty-title">You cannot open this Channel</p>
        <p className="muted">
          Private Channels are visible only to their Members. Check the Channel name, or browse
          the public Channels you can join.
        </p>
        <div className="form-actions">
          <a
            className="button button--primary"
            href={CHANNEL_DIRECTORY_PATH}
            onClick={(event) => handleSpaLinkClick(event, CHANNEL_DIRECTORY_PATH, onNavigate)}
          >
            Browse public Channels
          </a>
        </div>
      </section>
    </div>
  );
}
