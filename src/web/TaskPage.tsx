import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { MessageAuthor } from "../shared/api";
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type Task,
  type UpdateTaskInput,
} from "../shared/projects";
import { CalendarIcon, CloseIcon, PriorityIcon, StatusIcon, TrashIcon, UsersIcon } from "./Icons";
import { AssigneeField, DueDateField, PriorityField, StatusField } from "./TaskFieldControls";

/** How long typing pauses before it is saved. */
const AUTOSAVE_MS = 800;

export interface TaskPageProps {
  task: Task;
  members: readonly MessageAuthor[];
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
  onEdit,
  onDelete,
  onClose,
}: TaskPageProps): React.JSX.Element {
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
        {confirmingDelete ? (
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
        </div>
        <AutosaveText
          className="task-page-text"
          label="Description"
          placeholder="Add details…"
          value={task.description}
          maxLength={TASK_DESCRIPTION_MAX_LENGTH}
          onSave={(description) => save({ description })}
        />
      </div>
    </aside>
  );
}

function PropertyRow({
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

/**
 * Text that grows with its content and saves itself after a pause, on leaving
 * the field, and when it is taken off the screen. While someone types, their
 * text stays put even if another Member changes the saved one.
 */
function AutosaveText({
  className,
  label,
  placeholder,
  value,
  maxLength,
  singleLine = false,
  onSave,
}: {
  className: string;
  label: string;
  placeholder?: string;
  value: string;
  maxLength: number;
  /** Enter leaves the field, and an empty text is not saved. */
  singleLine?: boolean;
  onSave: (value: string) => Promise<boolean>;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const shown = draft ?? value;

  /** The last text handed to `onSave`, so that one text is never sent twice. */
  const sent = useRef(value);
  async function flush(): Promise<boolean> {
    const text = draft?.trim();
    if (text === undefined || text === value || text === sent.current) {
      return true;
    }
    if (singleLine && text === "") {
      return true;
    }
    sent.current = text;
    const saved = await onSave(text);
    if (!saved) {
      sent.current = value;
    }
    return saved;
  }
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useEffect(() => {
    if (draft === null) {
      return undefined;
    }
    const timer = setTimeout(() => void flushRef.current(), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [draft]);
  useEffect(() => () => void flushRef.current(), []);

  useLayoutEffect(() => {
    const element = field.current;
    if (element !== null) {
      element.style.height = "auto";
      element.style.height = `${element.scrollHeight}px`;
    }
  }, [shown]);

  return (
    <textarea
      ref={field}
      className={className}
      aria-label={label}
      placeholder={placeholder}
      rows={1}
      value={shown}
      maxLength={maxLength}
      onChange={(event) => {
        if (draft === null) {
          sent.current = value;
        }
        setDraft(singleLine ? event.target.value.replace(/\n/g, " ") : event.target.value);
      }}
      onBlur={() => {
        const left = draft;
        void flush().then((saved) => {
          if (saved) {
            setDraft((current) => (current === left ? null : current));
          }
        });
      }}
      onKeyDown={(event) => {
        if (singleLine && event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}
