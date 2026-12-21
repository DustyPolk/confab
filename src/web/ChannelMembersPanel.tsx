import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import {
  ApiRequestError,
  addChannelMember,
  fetchChannelMembers,
  removeChannelMember,
} from "./api";
import { CloseIcon } from "./Icons";
import { MemberPicker } from "./MemberPicker";
import { usePresence } from "./presence";
import { useRealtime } from "./realtime";
import { useUserIdentity } from "./user-identity";
import { useAppMenuActions } from "./context-menu/app-actions";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { buildMemberMenu } from "./context-menu/menus/member";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { UserAvatar } from "./UserAvatar";

interface ChannelMembersPanelProps {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  onSignedOut: () => void;
  onSelfRemoved: () => Promise<void>;
  onAccessLost: () => Promise<void>;
  onClose: () => void;
  /** Optional callback to keep the Channel header's member count/avatar stack in sync. */
  onMembersChange?: (members: MemberDirectoryEntry[]) => void;
  /** The Channel controls that a narrow header has no room for; shown only there. */
  channelDetails: ReactNode;
}

function sortMembers(entries: readonly MemberDirectoryEntry[]): MemberDirectoryEntry[] {
  return [...entries].sort((left, right) => {
    const byName = left.displayName.localeCompare(right.displayName, undefined, {
      sensitivity: "base",
    });
    return byName !== 0 ? byName : left.handle.localeCompare(right.handle);
  });
}

/**
 * Slack-style docked right-hand Channel Members pane: lists the Channel's
 * active Members (never emails), lets any Channel member add or remove active
 * Members on non-`#general` Channels, and keeps `#general` read-only.
 */
export function ChannelMembersPanel({
  channel,
  session,
  onSignedOut,
  onSelfRemoved,
  onAccessLost,
  onClose,
  onMembersChange,
  channelDetails,
}: ChannelMembersPanelProps): React.JSX.Element {
  const { reconnectCount } = useRealtime();
  const { resolveUser } = useUserIdentity();
  const presence = usePresence();
  const seenReconnectCount = useRef(reconnectCount);
  const [members, setMembers] = useState<MemberDirectoryEntry[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [membersAttempt, setMembersAttempt] = useState(0);
  const [selectedMember, setSelectedMember] = useState<MemberDirectoryEntry | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setMembers(null);
    setMembersError(null);
    setAddError(null);
    setRemoveError(null);
    setSelectedMember(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchChannelMembers(channel.id, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setMembers(result.members);
        onMembersChange?.(result.members);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setMembersError(error.message);
          if (error.status === 403 || error.status === 404) {
            await onAccessLost();
          }
          return;
        }
        setMembersError("Could not load Members. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [channel.id, membersAttempt, onAccessLost, onMembersChange, onSignedOut]);

  useEffect(() => {
    if (reconnectCount === seenReconnectCount.current) {
      return;
    }
    seenReconnectCount.current = reconnectCount;
    const controller = new AbortController();
    void fetchChannelMembers(channel.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setMembers(result.members);
          setMembersError(null);
          onMembersChange?.(result.members);
        }
      })
      .catch(() => {
        // Silent reconnect refresh; Retry button handles hard failures.
      });
    return () => {
      controller.abort();
    };
  }, [channel.id, onMembersChange, reconnectCount]);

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
      const result = await addChannelMember(channel.id, target.id);
      setMembers((current) => {
        const next =
          current === null
            ? [result.member]
            : sortMembers([
                ...current.filter((entry) => entry.id !== result.member.id),
                result.member,
              ]);
        onMembersChange?.(next);
        return next;
      });
      setSelectedMember(null);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setAddError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onAccessLost();
          return;
        }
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
      await removeChannelMember(channel.id, member.id);
      if (isSelf) {
        await onSelfRemoved();
        return;
      }
      setMembers((current) => {
        if (current === null) {
          return current;
        }
        const next = current.filter((entry) => entry.id !== member.id);
        onMembersChange?.(next);
        return next;
      });
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setRemoveError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onAccessLost();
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
                onClick={() => setMembersAttempt((attempt) => attempt + 1)}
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
                      presence={presence.statusOf(member.id)}
                    />
                    <span className="channel-member-copy">
                      <span className="channel-member-name-line">
                        <span className="channel-member-name">{member.displayName}</span>
                        {isSelf ? <span className="member-you">You</span> : null}
                      </span>
                      <span className="channel-member-handle">@{member.handle}</span>
                    </span>
                    {!isGeneral ? (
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

          {!isGeneral ? (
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
                label="Add a Member"
                hint="Search active Members by display name or Handle. Only active Members can be added to a Channel."
                selected={selectedMember}
                onSelect={handleSelect}
                excludeIds={memberIds}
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
          ) : null}
        </section>
      </div>
    </aside>
  );
}
