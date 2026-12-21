import { useEffect, useRef, useState } from "react";

import type { MessageAuthor } from "../shared/api";
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type Task,
  type TaskFields,
  type UpdateTaskInput,
} from "../shared/projects";
import { ApiRequestError } from "./api";
import { CloseIcon } from "./Icons";
import { AssigneeSelect, PrioritySelect, StatusSelect } from "./TaskFieldControls";

export interface TaskDialogProps {
  task: Task;
  members: readonly MessageAuthor[];
  onSave: (input: UpdateTaskInput) => Promise<void>;
  onDelete: () => Promise<void>;
  onClose: () => void;
}

function toFields(task: Task): TaskFields {
  return {
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    assigneeId: task.assignee?.id ?? null,
    dueDate: task.dueDate,
  };
}

/** Edits every field of one Task. Saves only what changed, so concurrent edits survive. */
export function TaskDialog({
  task,
  members,
  onSave,
  onDelete,
  onClose,
}: TaskDialogProps): React.JSX.Element {
  const [opened] = useState(() => toFields(task));
  const [draft, setDraft] = useState(opened);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  function set<K extends keyof TaskFields>(field: K, value: TaskFields[K]): void {
    setDraft((current) => ({ ...current, [field]: value }));
    setError(null);
  }

  async function run(work: () => Promise<void>, fallback: string): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await work();
      onClose();
    } catch (caught) {
      setError(
        caught instanceof ApiRequestError
          ? (Object.values(caught.fields ?? {})[0] ?? caught.message)
          : fallback,
      );
      setBusy(false);
    }
  }

  function save(): void {
    if (draft.title.trim().length === 0) {
      setError("Enter a task title.");
      return;
    }
    const changes = Object.fromEntries(
      Object.entries(draft).filter(([field, value]) => opened[field as keyof TaskFields] !== value),
    ) as UpdateTaskInput;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    void run(() => onSave(changes), "Could not save the task. Please try again.");
  }

  return (
    <dialog
      ref={dialogRef}
      className="task-dialog"
      aria-labelledby="task-dialog-title"
      data-testid="task-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) {
          onClose();
        }
      }}
    >
      <form
        noValidate
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <header className="task-dialog-header">
          <h2 id="task-dialog-title">Edit task</h2>
          <button
            type="button"
            className="button--icon"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </header>
        {error !== null ? (
          <div className="alert alert--error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="task-title">Title</label>
          <input
            id="task-title"
            value={draft.title}
            maxLength={TASK_TITLE_MAX_LENGTH}
            autoComplete="off"
            onChange={(event) => set("title", event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="task-description">Description</label>
          <textarea
            id="task-description"
            rows={5}
            value={draft.description}
            maxLength={TASK_DESCRIPTION_MAX_LENGTH}
            onChange={(event) => set("description", event.target.value)}
          />
        </div>
        <div className="task-dialog-grid">
          <div className="field">
            <label htmlFor="task-status">Status</label>
            <StatusSelect
              id="task-status"
              value={draft.status}
              onChange={(value) => set("status", value)}
            />
          </div>
          <div className="field">
            <label htmlFor="task-assignee">Assignee</label>
            <AssigneeSelect
              id="task-assignee"
              value={draft.assigneeId}
              current={task.assignee}
              members={members}
              onChange={(value) => set("assigneeId", value)}
            />
          </div>
          <div className="field">
            <label htmlFor="task-due">Due date</label>
            <input
              id="task-due"
              type="date"
              value={draft.dueDate ?? ""}
              onChange={(event) => set("dueDate", event.target.value || null)}
            />
          </div>
          <div className="field">
            <label htmlFor="task-priority">Priority</label>
            <PrioritySelect
              id="task-priority"
              value={draft.priority}
              onChange={(value) => set("priority", value)}
            />
          </div>
        </div>
        <footer className="task-dialog-actions">
          {confirmingDelete ? (
            <button
              type="button"
              className="button button--danger"
              disabled={busy}
              onClick={() => {
                void run(onDelete, "Could not delete the task. Please try again.");
              }}
            >
              Delete this task
            </button>
          ) : (
            <button
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={() => setConfirmingDelete(true)}
            >
              Delete
            </button>
          )}
          <button type="submit" className="button button--primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
