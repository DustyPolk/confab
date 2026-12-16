import { useCallback, useEffect, useMemo, useState } from "react";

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
import { MemberPicker } from "./MemberPicker";

interface ChannelMembersPanelProps {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  onSignedOut: () => void;
  /** Refreshes Conversations after the acting Member removes themselves. */
  onSelfRemoved: () => Promise<void>;
  /**
   * Called when the server reports that the acting Member no longer has
   * Channel access (for example after another Member removed them). The
   * surrounding Channel view re-evaluates access from the refreshed
   * Conversations.
   */
  onAccessLost: () => Promise<void>;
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
 * Channel details member management: lists the Channel's active Members (ID,
 * Handle, display name, Avatar; never emails), lets any Channel member add an
 * active Member through the reusable MemberPicker, and lets them remove a
 * Member (including themselves). `#general` is read-only: its membership is
 * automatic, so no add or remove controls render. The API remains the
 * authority for every action.
 */
export function ChannelMembersPanel({
  channel,
  session,
  onSignedOut,
  onSelfRemoved,
  onAccessLost,
}: ChannelMembersPanelProps): React.JSX.Element {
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
  }, [channel.id, membersAttempt, onAccessLost, onSignedOut]);

  const memberIds = useMemo(() => (members ?? []).map((member) => member.id), [members]);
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
      setMembers((current) =>
        current === null
          ? [result.member]
          : sortMembers([...current.filter((entry) => entry.id !== result.member.id), result.member]),
      );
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
          // The chosen Member may have been deactivated since the picker loaded.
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
      setMembers((current) =>
        current === null ? current : current.filter((entry) => entry.id !== member.id),
      );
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
    <section className="channel-members" aria-labelledby="channel-members-heading">
      <div className="channel-members-head">
        <h3 id="channel-members-heading">Members</h3>
        <p className="channel-members-hint muted">
          {isGeneral
            ? `Everyone in ${session.workspace.name} belongs to #${channel.slug} automatically.`
            : `Only the active Members listed here can see #${channel.slug}.`}
        </p>
      </div>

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
      ) : members === null ? (
        <p className="muted" role="status">
          Loading Members…
        </p>
      ) : members.length === 0 ? (
        <p className="muted">No active Members.</p>
      ) : (
        <ul className="channel-member-list">
          {members.map((member) => {
            const isSelf = member.id === session.user.id;
            return (
              <li className="channel-member-row" key={member.id}>
                <span
                  className="avatar"
                  style={{ backgroundColor: member.avatar.color }}
                  aria-hidden="true"
                >
                  {member.avatar.initials}
                </span>
                <span className="channel-member-copy">
                  <span className="channel-member-name">{member.displayName}</span>
                  {isSelf ? <span className="member-you">You</span> : null}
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
  );
}
