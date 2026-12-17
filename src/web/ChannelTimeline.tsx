import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
} from "../shared/api";
import { ConversationTimeline } from "./ConversationTimeline";

interface ChannelTimelineProps {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  onSignedOut: () => void;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Called when the server reports the acting Member no longer has access. */
  onAccessLost: () => Promise<void>;
  /** Reports updated Conversation read state so the sidebar badge clears. */
  onConversationReadState?: (state: ConversationReadState) => void;
  /** Thread root from a `?thread=` deep link; opens the Thread panel on load. */
  initialThreadRootId?: string | null;
  /** Mirrors Thread open/close into the `?thread=` route query. */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
}

/**
 * Channel Message timeline and composer. This thin wrapper adapts a Channel to
 * the shared `ConversationTimeline`, so Channel and DM timelines use one
 * implementation of optimistic pending/sent/failed states, same-key retry,
 * older-Message pagination, empty/error states, access-loss handling, and
 * sidebar refreshes.
 */
export function ChannelTimeline({
  channel,
  session,
  onSignedOut,
  onRefreshConversations,
  onAccessLost,
  onConversationReadState,
  initialThreadRootId = null,
  onThreadRouteChange,
}: ChannelTimelineProps): React.JSX.Element {
  // Admins may delete any Message in a public Channel (public-Channel
  // moderation); private Channels and DMs are author-only.
  const canModeratePublicChannel =
    channel.visibility === "public" && session.membership.role === "admin";
  return (
    <ConversationTimeline
      target={{ kind: "conversation", conversationId: channel.id }}
      session={session}
      canModeratePublicChannel={canModeratePublicChannel}
      regionLabel={`#${channel.slug} Messages`}
      placeholder={`Message #${channel.slug}`}
      emptyDescription={`Messages posted in #${channel.slug} will appear here.`}
      onSignedOut={onSignedOut}
      onRefreshConversations={onRefreshConversations}
      onAccessLost={onAccessLost}
      mentionScope={{ kind: "channel", channelId: channel.id }}
      onConversationReadState={onConversationReadState}
      initialThreadRootId={initialThreadRootId}
      onThreadRouteChange={onThreadRouteChange}
    />
  );
}
