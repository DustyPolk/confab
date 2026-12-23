import { useEffect, useRef, useState, type ReactNode } from "react";

import type { MessageAuthor } from "../shared/api";
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type Task,
  type UpdateTaskInput,
} from "../shared/projects";
import { useIsArchived } from "./archived";
import { AutosaveText } from "./AutosaveText";
import {
  CalendarIcon,
  CloseIcon,
  MessageSquareIcon,
  PriorityIcon,
  StatusIcon,
  TrashIcon,
  UsersIcon,
} from "./Icons";
import { messageJumpPath } from "./message-links";
import { handleSpaLinkClick } from "./router";
import { AssigneeField, DueDateField, PriorityField, StatusField } from "./TaskFieldControls";

export interface TaskPageProps {
  task: Task;
  members: readonly MessageAuthor[];
  /** Where the Channel's Messages are, to open the one this Task was made from. */
  conversationPath: string;
  onNavigate: (path: string) => void;
  /** Saves a change. Resolves false, with the reason shown elsewhere, when it fails. */
  onEdit: (input: UpdateTaskInput) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
  onClose: () => void;
}

/**
 * One Task as a page beside its Project: the title, its properties, and free
 * text. Everything saves as it changes, so there is nothing to submit.
 */
export function TaskPage({
  task,
  members,
  conversationPath,
  onNavigate,
  onEdit,
  onDelete,
  onClose,
}: TaskPageProps): React.JSX.Element {
  const archived = useIsArchived();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleted = useRef(false);
  const page = useRef<HTMLElement>(null);
  const [opener] = useState(() => document.activeElement);

  // Focus moves in when the page opens and back to where it was when it closes.
  useEffect(() => {
    page.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, [opener]);

  const { message } = task;
  const messagePath =
    message === null || message.deleted ? null : messageJumpPath(conversationPath, message);

  function save(input: UpdateTaskInput): Promise<boolean> {
    return deleted.current ? Promise.resolve(true) : onEdit(input);
  }

  return (
    <aside
      ref={page}
      className="task-page"
      role="dialog"
      aria-label={task.title}
      data-testid="task-page"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onClose();
        }
      }}
    >
      <div className="task-page-bar">
        <button type="button" className="button--icon" aria-label="Close" onClick={onClose}>
          <CloseIcon size={16} />
        </button>
        {archived ? null : confirmingDelete ? (
          <div className="task-page-confirm" role="group" aria-label="Confirm task deletion">
            <span>Delete this task?</span>
            <button
              type="button"
              className="button button--danger"
              disabled={deleting}
              onClick={() => {
                setDeleting(true);
                deleted.current = true;
                void onDelete().then((done) => {
                  if (done) {
                    onClose();
                    return;
                  }
                  deleted.current = false;
                  setDeleting(false);
                });
              }}
            >
              Delete
            </button>
            <button
              type="button"
              className="button button--ghost"
              disabled={deleting}
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="button--icon"
            aria-label="Delete task"
            title="Delete task"
            onClick={() => setConfirmingDelete(true)}
          >
            <TrashIcon size={16} />
          </button>
        )}
      </div>
      <div className="task-page-body">
        <AutosaveText
          className="task-page-title"
          label="Title"
          value={task.title}
          maxLength={TASK_TITLE_MAX_LENGTH}
          singleLine
          onSave={(title) => save({ title })}
        />
        <div className="task-properties">
          <PropertyRow icon={<StatusIcon size={16} />} name="Status">
            <StatusField
              label="Status"
              value={task.status}
              onChange={(status) => void save({ status })}
            />
          </PropertyRow>
          <PropertyRow icon={<UsersIcon size={16} />} name="Assignee">
            <AssigneeField
              label="Assignee"
              empty="Empty"
              current={task.assignee}
              members={members}
              onChange={(assigneeId) => void save({ assigneeId })}
            />
          </PropertyRow>
          <PropertyRow icon={<CalendarIcon size={16} />} name="Due">
            <DueDateField
              label="Due"
              empty="Empty"
              task={task}
              onChange={(dueDate) => void save({ dueDate })}
            />
          </PropertyRow>
          <PropertyRow icon={<PriorityIcon size={16} />} name="Priority">
            <PriorityField
              label="Priority"
              empty="Empty"
              value={task.priority}
              onChange={(priority) => void save({ priority })}
            />
          </PropertyRow>
          {message !== null ? (
            <PropertyRow icon={<MessageSquareIcon size={16} />} name="Source">
              {messagePath !== null ? (
                <a
                  className="property task-source"
                  href={messagePath}
                  onClick={(event) => handleSpaLinkClick(event, messagePath, onNavigate)}
                >
                  From a message
                </a>
              ) : (
                <span className="property task-source">From a message that was deleted</span>
              )}
            </PropertyRow>
          ) : null}
        </div>
        <AutosaveText
          className="task-page-text"
          label="Description"
          placeholder={archived ? "No details" : "Add details…"}
          value={task.description}
          maxLength={TASK_DESCRIPTION_MAX_LENGTH}
          onSave={(description) => save({ description })}
        />
      </div>
    </aside>
  );
}

export function PropertyRow({
  icon,
  name,
  children,
}: {
  icon: ReactNode;
  name: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="task-property">
      <span className="task-property-name" aria-hidden="true">
        {icon}
        {name}
      </span>
      {children}
    </div>
  );
}
