import type { AuthSessionResponse, ChannelSummary, ConversationSummary } from "../shared/api";
import { ConversationTimeline } from "./ConversationTimeline";

interface ChannelTimelineProps {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  onSignedOut: () => void;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Called when the server reports the acting Member no longer has access. */
  onAccessLost: () => Promise<void>;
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
}: ChannelTimelineProps): React.JSX.Element {
  return (
    <ConversationTimeline
      target={{ kind: "conversation", conversationId: channel.id }}
      session={session}
      regionLabel={`#${channel.slug} Messages`}
      placeholder={`Message #${channel.slug}`}
      emptyDescription={`Messages posted in #${channel.slug} will appear here.`}
      onSignedOut={onSignedOut}
      onRefreshConversations={onRefreshConversations}
      onAccessLost={onAccessLost}
    />
  );
}
