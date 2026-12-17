import { useCallback, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import { ConversationTimeline } from "./ConversationTimeline";
import { MemberPicker } from "./MemberPicker";
import { dmConversationPath } from "./router";
import { useUserIdentity } from "./user-identity";

interface NewDirectMessagePageProps {
  session: AuthSessionResponse;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/**
 * New 1:1 DM surface at `/dm/new`: pick one active Member (the reusable
 * MemberPicker excludes the acting Member and never shows emails), then see an
 * empty compose view. Nothing is created by visiting this route, opening the
 * picker, or selecting a recipient; the server creates the fixed two-
 * participant DM Conversation atomically with the first Message, after which
 * this view refreshes Conversations and navigates to the DM view.
 */
export function NewDirectMessagePage({
  session,
  onRefreshConversations,
  onNavigate,
  onSignedOut,
}: NewDirectMessagePageProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const [selected, setSelected] = useState<MemberDirectoryEntry | null>(null);
  const resolvedSelected = selected !== null ? resolveUser(selected) : null;

  const handleAccessLost = useCallback(async (): Promise<void> => {
    await onRefreshConversations();
  }, [onRefreshConversations]);

  const handleDirectMessageSent = useCallback(
    (conversation: ConversationSummary): void => {
      onNavigate(dmConversationPath(conversation.id));
    },
    [onNavigate],
  );

  return (
    <div className="channel-view dm-view dm-new-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>New direct message</h2>
        <p className="conversation-subtitle">
          Choose an active Member to start a 1:1 conversation. Nothing is created until you send
          the first Message.
        </p>
      </header>

      <section className="new-dm-picker" aria-label="Choose a Member">
        <MemberPicker
          id="new-dm-member"
          label="To"
          hint="Active Members only; yourself is excluded. Select one to open the composer."
          placeholder="Search active Members by display name or Handle"
          excludeIds={[session.user.id]}
          selected={selected}
          onSelect={setSelected}
          onUnauthorized={onSignedOut}
        />
      </section>

      {resolvedSelected !== null ? (
        <ConversationTimeline
          key={resolvedSelected.id}
          target={{ kind: "new_dm", recipient: resolvedSelected }}
          session={session}
          regionLabel={`New message to ${resolvedSelected.displayName}`}
          placeholder={`Message @${resolvedSelected.handle}`}
          emptyDescription={`Send the first message to start a direct message with ${resolvedSelected.displayName}.`}
          onSignedOut={onSignedOut}
          onRefreshConversations={onRefreshConversations}
          onAccessLost={handleAccessLost}
          onDirectMessageSent={handleDirectMessageSent}
        />
      ) : (
        <div className="conversation-empty">
          <p className="empty-title">Choose someone to message</p>
          <p className="muted">
            Select an active Member above to open an empty direct message composer.
          </p>
        </div>
      )}
    </div>
  );
}
