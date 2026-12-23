import { useCallback, useMemo, useState, type ReactNode } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import { isBot } from "../shared/bots";
import { ApiRequestError } from "./api";
import { AuthorBadge } from "./AuthorBadge";
import { CustomStatusText } from "./custom-status";
import { sortMembers } from "./channel-members";
import { CloseIcon } from "./Icons";
import { MemberPicker } from "./MemberPicker";
import { usePresence } from "./presence";
import type { OpenChannelMembers } from "./use-channel-members";
import { useUserIdentity } from "./user-identity";
import { useAppMenuActions } from "./context-menu/app-actions";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { buildMemberMenu } from "./context-menu/menus/member";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { UserAvatar } from "./UserAvatar";

interface ChannelMembersPanelProps {
  channel: ChannelSummary;
  channelMembers: OpenChannelMembers;
  session: AuthSessionResponse;
  onSignedOut: () => void;
  onSelfRemoved: () => Promise<void>;
  onClose: () => void;
  /** The Channel controls that a narrow header has no room for; shown only there. */
  channelDetails: ReactNode;
}

/**
 * Slack-style docked right-hand Channel Members pane: lists the Channel's
 * active Members (never emails) and lets any Channel member add or remove active
 * Members. Everyone is in `#general`, so only bots come and go there.
 */
export function ChannelMembersPanel({
  channel,
  channelMembers,
  session,
  onSignedOut,
  onSelfRemoved,
  onClose,
  channelDetails,
}: ChannelMembersPanelProps): React.JSX.Element {
  const { members, error: membersError, store } = channelMembers;
  const { resolveUser } = useUserIdentity();
  const presence = usePresence();
  const [selectedMember, setSelectedMember] = useState<MemberDirectoryEntry | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const resolvedMembers = useMemo(
    () => (members === null ? null : sortMembers(members.map(resolveUser))),
    [members, resolveUser],
  );
  const memberIds = useMemo(() => (members ?? []).map((member) => member.id), [members]);

  const appActions = useAppMenuActions();
  const memberMenuTargets = useContextMenuTargets((target) => {
    const userId = target.closest<HTMLElement>("li[data-context-user-id]")?.dataset.contextUserId;
    const member = resolvedMembers?.find((entry) => entry.id === userId);
    if (member === undefined) {
      return null;
    }
    return buildMemberMenu({
      memberId: member.id,
      isSelf: member.id === session.user.id,
      canMessage: appActions !== null,
      actions: {
        message: () => appActions?.openDirectMessage(member.id),
        copyHandle: () => {
          void copyToClipboard(`@${member.handle}`);
        },
      },
    });
  });
  const isGeneral = channel.isGeneral;

  const handleSelect = useCallback((member: MemberDirectoryEntry | null): void => {
    setSelectedMember(member);
    setAddError(null);
  }, []);

  async function handleAdd(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (adding) {
      return;
    }
    if (selectedMember === null) {
      setAddError("Choose a Member to add.");
      return;
    }
    const target = selectedMember;
    setAdding(true);
    setAddError(null);
    setRemoveError(null);
    try {
      await store.add(target.id);
      setSelectedMember(null);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          return;
        }
        setAddError(error.message);
        if (error.status === 409) {
          setSelectedMember(null);
        }
        return;
      }
      setAddError("Could not add the Member. Please try again.");
    } finally {
      setAdding(false);
    }
  }

  async function handleRemove(member: MemberDirectoryEntry): Promise<void> {
    if (removingId !== null) {
      return;
    }
    const isSelf = member.id === session.user.id;
    setRemovingId(member.id);
    setRemoveError(null);
    setAddError(null);
    try {
      await store.remove(member.id);
      if (isSelf) {
        await onSelfRemoved();
      }
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status !== 401) {
          setRemoveError(error.message);
        }
        return;
      }
      setRemoveError("Could not remove the Member. Please try again.");
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <aside
      className="right-pane"
      role="region"
      aria-labelledby="channel-members-heading"
      data-testid="channel-members-panel"
    >
      <header className="right-pane-head">
        <div className="right-pane-title">
          <h3 id="channel-members-heading">Members</h3>
          {members !== null ? (
            <span className="thread-panel-count">{members.length}</span>
          ) : null}
        </div>
        <button
          type="button"
          className="button--icon"
          aria-label="Close members"
          title="Close members"
          onClick={onClose}
        >
          <CloseIcon size={17} />
        </button>
      </header>

      <div className="right-pane-scroll">
        <section className="channel-details" aria-label="Channel details">
          {channelDetails}
        </section>
        <section className="channel-members">
          <p className="channel-members-hint">
            {isGeneral
              ? `Everyone in ${session.workspace.name} belongs to #${channel.slug} automatically.`
              : `Only the active Members listed here can see #${channel.slug}.`}
          </p>
          {channel.visibility === "private" ? (
            <p className="channel-members-hint">
              Any member can remove any other member, including whoever created the Channel.
              Removals are not announced, and a removed Member cannot come back unless a member adds
              them again.
            </p>
          ) : null}

          {removeError !== null ? (
            <div className="alert alert--error" role="alert">
              {removeError}
            </div>
          ) : null}

          {membersError !== null ? (
            <div className="channel-members-state">
              <div className="alert alert--error" role="alert">
                {membersError}
              </div>
              <button
                className="button button--ghost"
                type="button"
                onClick={store.refresh}
              >
                Try again
              </button>
            </div>
          ) : resolvedMembers === null ? (
            <p className="muted" role="status">
              Loading Members…
            </p>
          ) : resolvedMembers.length === 0 ? (
            <p className="muted">No active Members.</p>
          ) : (
            <ul className="channel-member-list" {...memberMenuTargets}>
              {resolvedMembers.map((member) => {
                const isSelf = member.id === session.user.id;
                return (
                  <li className="channel-member-row" key={member.id} data-context-user-id={member.id}>
                    <UserAvatar
                      avatar={member.avatar}
                      presence={isBot(member.id) ? null : presence.statusOf(member.id)}
                    />
                    <span className="channel-member-copy">
                      <span className="channel-member-name-line">
                        <span className="channel-member-name">{member.displayName}</span>
                        <AuthorBadge authorId={member.id} />
                        {isSelf ? <span className="member-you">You</span> : null}
                      </span>
                      <span className="channel-member-handle">@{member.handle}</span>
                      <CustomStatusText userId={member.id} className="channel-member-handle" />
                      {member.botReads !== undefined ? (
                        <span className="channel-member-handle">
                          {member.botReads === "all"
                            ? "Reads every message here"
                            : "Reads messages that mention it, and its threads"}
                        </span>
                      ) : null}
                    </span>
                    {!isGeneral || isBot(member.id) ? (
                      <button
                        className="button button--ghost"
                        type="button"
                        aria-label={`Remove ${member.displayName} from #${channel.slug}`}
                        disabled={removingId !== null}
                        onClick={() => {
                          void handleRemove(member);
                        }}
                      >
                        {removingId === member.id ? "Removing…" : "Remove"}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          <form
            className="channel-add-member"
            noValidate
            aria-busy={adding}
            onSubmit={(event) => {
              void handleAdd(event);
            }}
          >
            {addError !== null ? (
              <div className="alert alert--error" role="alert">
                {addError}
              </div>
            ) : null}
            <MemberPicker
              id="channel-member-picker"
              label={isGeneral ? "Add a bot" : "Add a Member"}
              hint={
                isGeneral
                  ? "Search bots by display name or Handle."
                  : "Search active Members by display name or Handle. Only active Members can be added to a Channel."
              }
              selected={selectedMember}
              onSelect={handleSelect}
              excludeIds={memberIds}
              offers={isGeneral ? isBot : undefined}
              emptyText={isGeneral ? "No bots to add." : undefined}
              disabled={adding}
              onUnauthorized={onSignedOut}
            />
            <div className="form-actions">
              <button
                className="button button--primary"
                type="submit"
                disabled={adding || selectedMember === null}
              >
                {adding ? "Adding…" : "Add to Channel"}
              </button>
            </div>
          </form>
        </section>
      </div>
    </aside>
  );
}
