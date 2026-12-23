import type { MemberDirectoryEntry } from "../shared/api";
import { useAppMenuActions } from "./context-menu/app-actions";
import { CloseIcon } from "./Icons";
import { CustomStatusMark, CustomStatusText } from "./custom-status";
import { usePresence } from "./presence";
import { UserAvatar } from "./UserAvatar";

/** Who is in a group DM. The people never change, so there is nothing to add or remove. */
export function GroupPeoplePanel({
  self,
  people,
  onClose,
}: {
  self: MemberDirectoryEntry;
  /** Everyone else in the group. */
  people: readonly MemberDirectoryEntry[];
  onClose: () => void;
}): React.JSX.Element {
  const presence = usePresence();
  const appActions = useAppMenuActions();
  return (
    <aside
      className="right-pane"
      role="region"
      aria-labelledby="group-people-heading"
      data-testid="group-people-panel"
    >
      <header className="right-pane-head">
        <div className="right-pane-title">
          <h3 id="group-people-heading">People</h3>
          <span className="thread-panel-count">{people.length + 1}</span>
        </div>
        <button
          type="button"
          className="button--icon"
          aria-label="Close people"
          title="Close people"
          onClick={onClose}
        >
          <CloseIcon size={17} />
        </button>
      </header>
      <div className="right-pane-scroll">
        <section className="channel-members">
          <p className="channel-members-hint">
            Only these people can see this group, and they stay the same. To talk with someone else
            too, start a new group. It won’t show these Messages.
          </p>
          <ul className="channel-member-list">
            {[self, ...people].map((member) => (
              <li className="channel-member-row" key={member.id}>
                <UserAvatar avatar={member.avatar} presence={presence.statusOf(member.id)} />
                <span className="channel-member-copy">
                  <span className="channel-member-name-line">
                    <span className="channel-member-name">{member.displayName}</span>
                    <CustomStatusMark userId={member.id} />
                    {member.id === self.id ? <span className="member-you">You</span> : null}
                  </span>
                  <span className="channel-member-handle">@{member.handle}</span>
                  <CustomStatusText userId={member.id} className="channel-member-handle" />
                </span>
                {member.id !== self.id && appActions !== null ? (
                  <button
                    className="button button--ghost"
                    type="button"
                    aria-label={`Message ${member.displayName}`}
                    onClick={() => appActions.openDirectMessage(member.id)}
                  >
                    Message
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </aside>
  );
}
