import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import { directMessageName, MAX_DM_RECIPIENTS } from "../shared/dm";
import { fetchMembers } from "./api";
import { isBot } from "../shared/bots";
import { ConversationTimeline } from "./ConversationTimeline";
import { CloseIcon } from "./Icons";
import { MemberPicker } from "./MemberPicker";
import { dmConversationPath } from "./router";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";

interface NewDirectMessagePageProps {
  session: AuthSessionResponse;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
  /** Recipient User ID from `?to=` (the "Message" context-menu action); selected once loaded. */
  preselectedUserId?: string | null;
}

/** Nobody has a DM with a bot. */
const isPerson = (userId: string): boolean => !isBot(userId);

/**
 * New DM surface at `/dm/new`: pick one active Member, or up to eight for a group
 * (the reusable MemberPicker excludes the acting Member and never shows emails), then
 * see an empty compose view. Nothing is created by visiting this route, opening the
 * picker, or selecting people; the server creates the DM
 * Conversation atomically with the first Message, after which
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
  const [selected, setSelected] = useState<readonly MemberDirectoryEntry[]>([]);
  const chosenList = useRef<HTMLUListElement>(null);
  const recipients = useMemo(() => selected.map(resolveUser), [selected, resolveUser]);
  // When the last person is removed, the hidden composer keeps what was typed for the next one.
  const [addressed, setAddressed] = useState(recipients);
  if (recipients.length > 0 && addressed !== recipients) {
    setAddressed(recipients);
  }
  const target = useMemo(
    () => ({ kind: "new_dm" as const, recipients: addressed }),
    [addressed],
  );
  const [preselectMissing, setPreselectMissing] = useState(false);

  useEffect(() => {
    setPreselectMissing(false);
    if (preselectedUserId === null || preselectedUserId === session.user.id) {
      return;
    }
    const controller = new AbortController();
    void fetchMembers(controller.signal)
      .then((result) => {
        const match = result.members.find(
          (member) => member.id === preselectedUserId && isPerson(member.id),
        );
        if (controller.signal.aborted) {
          return;
        }
        if (match === undefined) {
          setPreselectMissing(true);
          return;
        }
        // A recipient the user picked by hand while this loaded wins over the link.
        setSelected((current) => (current.length === 0 ? [match] : current));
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

  // On a phone the list scrolls, so keep the person chosen last in view.
  const lastChosenId = selected.at(-1)?.id;
  useEffect(() => {
    chosenList.current?.scrollTo({ top: chosenList.current.scrollHeight });
  }, [lastChosenId]);

  const [firstRecipient] = addressed;
  const isGroup = addressed.length > 1;
  const name = directMessageName(addressed);
  return (
    <div className="channel-view dm-view dm-new-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>New direct message</h2>
        <p className="conversation-subtitle">
          Choose up to {MAX_DM_RECIPIENTS} active Members. Nothing is created until you send the
          first Message.
        </p>
      </header>

      <section className="new-dm-picker" aria-label="Choose people">
        {recipients.length > 0 ? (
          <ul className="new-dm-people" ref={chosenList} aria-label="Chosen people">
            {recipients.map((member) => (
              <li
                className="new-dm-person"
                key={member.id}
                data-testid="new-dm-member-selected"
              >
                <UserAvatar avatar={member.avatar} size="xs" />
                <span className="member-picker-selected-copy">
                  <span className="member-picker-name">{member.displayName}</span>
                  <span className="member-picker-handle">@{member.handle}</span>
                </span>
                <button
                  className="button--icon"
                  type="button"
                  aria-label={`Remove ${member.displayName}`}
                  onClick={() =>
                    setSelected((current) => current.filter(({ id }) => id !== member.id))
                  }
                >
                  <CloseIcon size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {recipients.length < MAX_DM_RECIPIENTS ? (
          <MemberPicker
            id="new-dm-member"
            label={recipients.length === 0 ? "To" : "Add someone"}
            hint={
              recipients.length === 0
                ? "Choose one person, or several for a group."
                : "The people in a group can’t be changed later."
            }
            placeholder="Search active Members by display name or Handle"
            excludeIds={[session.user.id, ...selected.map(({ id }) => id)]}
            selected={null}
            onSelect={(member) => {
              if (member !== null) {
                setSelected((current) => [...current, member]);
              }
            }}
            offers={isPerson}
            onUnauthorized={onSignedOut}
          />
        ) : (
          <p className="field-hint">A group has at most {MAX_DM_RECIPIENTS + 1} people, with you.</p>
        )}
      </section>

      {firstRecipient !== undefined ? (
        <div className="new-dm-conversation" hidden={recipients.length === 0}>
          <ConversationTimeline
            target={target}
            session={session}
            regionLabel={`New message to ${name}`}
            placeholder={isGroup ? "Message the group" : `Message @${firstRecipient.handle}`}
            emptyDescription={
              isGroup
                ? "Send a message to start this group, or to continue it if you already have one."
                : `Send the first message to start a direct message with ${name}.`
            }
            onSignedOut={onSignedOut}
            onRefreshConversations={onRefreshConversations}
            onAccessLost={handleAccessLost}
            onDirectMessageSent={handleDirectMessageSent}
          />
        </div>
      ) : null}
      {recipients.length === 0 ? (
        <div className="conversation-empty">
          <p className="empty-title">Choose someone to message</p>
          <p className="muted">
            Select active Members above to open an empty direct message composer.
          </p>
          {preselectMissing ? (
            <p className="muted" role="status" data-testid="new-dm-preselect-missing">
              That Member is not available, so no one is selected. They may have been deactivated.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
