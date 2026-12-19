import { useCallback, useEffect, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import { fetchMembers } from "./api";
import { ConversationTimeline } from "./ConversationTimeline";
import { MemberPicker } from "./MemberPicker";
import { dmConversationPath } from "./router";
import { useUserIdentity } from "./user-identity";

interface NewDirectMessagePageProps {
  session: AuthSessionResponse;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
  /** Recipient User ID from `?to=` (the "Message" context-menu action); selected once loaded. */
  preselectedUserId?: string | null;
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
  preselectedUserId = null,
}: NewDirectMessagePageProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const [selected, setSelected] = useState<MemberDirectoryEntry | null>(null);
  const resolvedSelected = selected !== null ? resolveUser(selected) : null;
  const [preselectMissing, setPreselectMissing] = useState(false);

  useEffect(() => {
    setPreselectMissing(false);
    if (preselectedUserId === null || preselectedUserId === session.user.id) {
      return;
    }
    const controller = new AbortController();
    void fetchMembers(controller.signal)
      .then((result) => {
        const match = result.members.find((member) => member.id === preselectedUserId);
        if (controller.signal.aborted) {
          return;
        }
        if (match === undefined) {
          setPreselectMissing(true);
          return;
        }
        // A recipient the user picked by hand while this loaded wins over the link.
        setSelected((current) => current ?? match);
      })
      .catch(() => {
        // The picker stays available; a failed preselect only skips the shortcut.
      });
    return () => {
      controller.abort();
    };
  }, [preselectedUserId, session.user.id]);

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
          {preselectMissing ? (
            <p className="muted" role="status" data-testid="new-dm-preselect-missing">
              That Member is not available, so no one is selected. They may have been deactivated.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
