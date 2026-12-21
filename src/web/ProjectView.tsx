import { useState, type DragEvent } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import {
  PROJECT_NAME_MAX_LENGTH,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  TASK_TITLE_MAX_LENGTH,
  type Project,
  type Task,
  type TaskStatus,
  type UpdateTaskInput,
} from "../shared/projects";
import type { ProjectViewMode } from "../shared/routes";
import { ApiRequestError } from "./api";
import { ChevronLeftIcon, PencilIcon, TrashIcon } from "./Icons";
import { formatDueDate, isOverdue, isSamePlace, type ProjectState } from "./project-state";
import { deleteProject } from "./projects-api";
import { channelProjectsPath, handleSpaLinkClick } from "./router";
import { TaskDialog } from "./TaskDialog";
import { AssigneeSelect, PrioritySelect, StatusSelect } from "./TaskFieldControls";
import { useOpenProject, type ProjectScreenHandlers } from "./use-projects";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";

export interface ProjectViewProps extends ProjectScreenHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  projectId: string;
  view: ProjectViewMode;
  members: readonly MemberDirectoryEntry[];
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
}

const VIEWS: ReadonlyArray<{ mode: ProjectViewMode; label: string }> = [
  { mode: "table", label: "Table" },
  { mode: "board", label: "Board" },
];

/** One open Project as a table or a board, with inline Task creation. */
export function ProjectView({
  channel,
  session,
  projectId,
  view,
  members,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: ProjectViewProps): React.JSX.Element {
  const open = useOpenProject(projectId, members, { onSignedOut, onAccessLost });
  const [actionError, setActionError] = useState<string | null>(null);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const listPath = channelProjectsPath(channel.slug);

  /** Runs a change outside a dialog. Resolves false, with the reason shown, when it fails. */
  async function attempt(work: () => Promise<void>): Promise<boolean> {
    setActionError(null);
    try {
      await work();
      return true;
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return false;
      }
      setActionError(
        caught instanceof ApiRequestError
          ? (Object.values(caught.fields ?? {})[0] ?? caught.message)
          : "Could not save that change. Please try again.",
      );
      return false;
    }
  }

  const backLink = (
    <a
      className="project-back"
      href={listPath}
      onClick={(event) => handleSpaLinkClick(event, listPath, onNavigate)}
    >
      <ChevronLeftIcon size={14} />
      <span>All projects</span>
    </a>
  );

  const { state } = open;
  if (state === null) {
    return (
      <section className="projects" aria-label="Project">
        <div className="projects-inner">
          {backLink}
          {open.error !== null ? (
            <div className="projects-state">
              <div className="alert alert--error" role="alert">
                {open.error}
              </div>
              <button type="button" className="button button--ghost" onClick={open.retry}>
                Try again
              </button>
            </div>
          ) : open.gone ? (
            <div className="projects-state">
              <p className="empty-title">This project is not available</p>
              <p className="muted">It was deleted, or the link is wrong.</p>
            </div>
          ) : (
            <p className="muted" role="status">
              Loading project…
            </p>
          )}
        </div>
      </section>
    );
  }

  const { project } = state;
  const openTask = state.tasks.find((task) => task.id === openTaskId) ?? null;
  const canDelete =
    project.createdBy.id === session.user.id ||
    (channel.visibility === "public" && session.membership.role === "admin") ||
    (members.length > 0 && !members.some((member) => member.id === project.createdBy.id));
  const viewProps: TaskViewProps = {
    state,
    members,
    onEdit: (taskId, input) => {
      void attempt(() => open.editTask(taskId, input));
    },
    onAdd: (title, status) => attempt(() => open.addTask({ title, status })),
    onOpenTask: setOpenTaskId,
  };

  return (
    <section
      className="projects projects--open"
      aria-labelledby="project-heading"
      data-testid="project-view"
    >
      <div className="project-head">
        {backLink}
        <ProjectHeading
          project={project}
          canDelete={canDelete}
          onRename={(name) => attempt(() => open.rename(name))}
          onDelete={() =>
            attempt(async () => {
              await deleteProject(project.id);
              onNavigate(listPath);
            })
          }
        />
        <div className="project-views" role="group" aria-label="View">
          {VIEWS.map(({ mode, label }) => (
            <button
              key={mode}
              type="button"
              className="project-view-option"
              aria-pressed={view === mode}
              onClick={() =>
                onNavigate(channelProjectsPath(channel.slug, project.id, mode), { replace: true })
              }
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {open.error !== null || actionError !== null ? (
        <div className="alert alert--error project-alert" role="alert">
          {actionError ?? open.error}
        </div>
      ) : null}

      {view === "board" ? <TaskBoard {...viewProps} /> : <TaskTable {...viewProps} />}

      {openTask !== null ? (
        <TaskDialog
          key={openTask.id}
          task={openTask}
          members={members}
          onSave={(input) => open.editTask(openTask.id, input)}
          onDelete={() => open.removeTask(openTask.id)}
          onClose={() => setOpenTaskId(null)}
        />
      ) : null}
    </section>
  );
}

function ProjectHeading({
  project,
  canDelete,
  onRename,
  onDelete,
}: {
  project: Project;
  canDelete: boolean;
  onRename: (name: string) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<boolean>, done: () => void): Promise<void> {
    setBusy(true);
    if (await work()) {
      done();
    }
    setBusy(false);
  }

  if (draft !== null) {
    return (
      <form
        className="project-heading"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && draft.trim().length > 0) {
            void run(() => onRename(draft), () => setDraft(null));
          }
        }}
      >
        <div className="field project-rename">
          <input
            aria-label="Project name"
            autoFocus
            value={draft}
            maxLength={PROJECT_NAME_MAX_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setDraft(null);
              }
            }}
          />
        </div>
        <button type="submit" className="button button--primary" disabled={busy}>
          Rename
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={busy}
          onClick={() => setDraft(null)}
        >
          Cancel
        </button>
      </form>
    );
  }
  if (confirming) {
    return (
      <div className="project-heading" role="group" aria-label="Confirm project deletion">
        <p className="project-confirm">
          Delete “{project.name}”
          {project.taskCount > 0
            ? ` and its ${project.taskCount} ${project.taskCount === 1 ? "task" : "tasks"}`
            : ""}
          ? This cannot be undone.
        </p>
        <button
          type="button"
          className="button button--danger"
          disabled={busy}
          onClick={() => {
            void run(onDelete, () => undefined);
          }}
        >
          Delete project
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={busy}
          onClick={() => setConfirming(false)}
        >
          Cancel
        </button>
      </div>
    );
  }
  return (
    <div className="project-heading">
      <h3 id="project-heading" className="projects-title">
        {project.name}
      </h3>
      <button
        type="button"
        className="button--icon"
        aria-label="Rename project"
        title="Rename project"
        onClick={() => setDraft(project.name)}
      >
        <PencilIcon size={15} />
      </button>
      {canDelete ? (
        <button
          type="button"
          className="button--icon"
          aria-label="Delete project"
          title="Delete project"
          onClick={() => setConfirming(true)}
        >
          <TrashIcon size={15} />
        </button>
      ) : null}
    </div>
  );
}

interface TaskViewProps {
  state: ProjectState;
  members: readonly MemberDirectoryEntry[];
  onEdit: (taskId: string, input: UpdateTaskInput) => void;
  onAdd: (title: string, status: TaskStatus) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
}

/** A one-line form that keeps focus, so several Tasks can be typed in a row. */
function AddTask({
  status,
  onAdd,
}: {
  status: TaskStatus;
  onAdd: TaskViewProps["onAdd"];
}): React.JSX.Element {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="task-add"
      onSubmit={(event) => {
        event.preventDefault();
        const submitted = title;
        if (busy || submitted.trim().length === 0) {
          return;
        }
        setBusy(true);
        void onAdd(submitted, status).then((added) => {
          if (added) {
            setTitle((current) => (current === submitted ? "" : current));
          }
          setBusy(false);
        });
      }}
    >
      <input
        aria-label={`Add a task to ${TASK_STATUS_LABELS[status]}`}
        placeholder="Add a task"
        value={title}
        maxLength={TASK_TITLE_MAX_LENGTH}
        autoComplete="off"
        onChange={(event) => setTitle(event.target.value)}
      />
      {title.trim().length > 0 ? (
        <button type="submit" className="button button--ghost" disabled={busy}>
          Add
        </button>
      ) : null}
    </form>
  );
}

function TaskTable({
  state,
  members,
  onEdit,
  onAdd,
  onOpenTask,
}: TaskViewProps): React.JSX.Element {
  return (
    <div className="task-table-scroll">
      <table className="task-table">
        <thead>
          <tr>
            <th scope="col">Task</th>
            <th scope="col">Status</th>
            <th scope="col">Assignee</th>
            <th scope="col">Due</th>
            <th scope="col">Priority</th>
          </tr>
        </thead>
        <tbody>
          {state.tasks.map((task) => (
            <tr key={task.id} data-testid="task-row" data-status={task.status}>
              <th scope="row">
                <button type="button" className="task-open" onClick={() => onOpenTask(task.id)}>
                  {task.title}
                </button>
              </th>
              <td>
                <StatusSelect
                  label={`Status of ${task.title}`}
                  value={task.status}
                  onChange={(status) => onEdit(task.id, { status })}
                />
              </td>
              <td>
                <AssigneeSelect
                  label={`Assignee of ${task.title}`}
                  value={task.assignee?.id ?? null}
                  current={task.assignee}
                  members={members}
                  onChange={(assigneeId) => onEdit(task.id, { assigneeId })}
                />
              </td>
              <td>
                <DueDate task={task} empty="No date" />
              </td>
              <td>
                <PrioritySelect
                  label={`Priority of ${task.title}`}
                  value={task.priority}
                  onChange={(priority) => onEdit(task.id, { priority })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <AddTask status="todo" onAdd={onAdd} />
    </div>
  );
}

function DueDate({ task, empty }: { task: Task; empty?: string }): React.JSX.Element | null {
  if (task.dueDate === null) {
    return empty === undefined ? null : <span className="task-due task-due--none">{empty}</span>;
  }
  const overdue = isOverdue(task);
  return (
    <time
      className={overdue ? "task-due task-due--overdue" : "task-due"}
      dateTime={task.dueDate}
    >
      {overdue ? "Overdue " : ""}
      {formatDueDate(task.dueDate)}
    </time>
  );
}

interface DropPlace {
  status: TaskStatus;
  beforeTaskId: string | null;
}

/**
 * The board. Cards move by drag and drop; the status field in the Task dialog
 * is the way to move one by keyboard or touch.
 */
function TaskBoard({ state, onEdit, onAdd, onOpenTask }: TaskViewProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [place, setPlace] = useState<DropPlace | null>(null);

  /** The place under the pointer: before the first card whose middle is below it. */
  function placeAt(event: DragEvent<HTMLElement>, status: TaskStatus): DropPlace {
    const cards = event.currentTarget.querySelectorAll<HTMLElement>("[data-task-id]");
    for (const card of cards) {
      const box = card.getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) {
        return { status, beforeTaskId: card.dataset.taskId ?? null };
      }
    }
    return { status, beforeTaskId: null };
  }

  function endDrag(): void {
    setDraggedId(null);
    setPlace(null);
  }

  return (
    <div className="task-board">
      {TASK_STATUSES.map((status) => {
        const tasks = state.tasks.filter((task) => task.status === status);
        const target = place?.status === status ? place : null;
        return (
          <section
            key={status}
            className="task-column"
            aria-label={TASK_STATUS_LABELS[status]}
            data-status={status}
            data-drop={target !== null ? "" : undefined}
            onDragOver={(event) => {
              if (draggedId === null) {
                return;
              }
              event.preventDefault();
              const next = placeAt(event, status);
              if (target?.beforeTaskId !== next.beforeTaskId) {
                setPlace(next);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setPlace((current) => (current?.status === status ? null : current));
              }
            }}
            onDrop={(event) => {
              if (draggedId === null) {
                return;
              }
              event.preventDefault();
              const { beforeTaskId } = placeAt(event, status);
              if (!isSamePlace(state.tasks, draggedId, status, beforeTaskId)) {
                onEdit(draggedId, { status, beforeTaskId });
              }
              endDrag();
            }}
          >
            <h4 className="task-column-head">
              {TASK_STATUS_LABELS[status]} <span className="task-column-count">{tasks.length}</span>
            </h4>
            <ul className="task-cards">
              {tasks.map((task) => (
                <li
                  key={task.id}
                  className="task-card"
                  data-testid="task-card"
                  data-task-id={task.id}
                  data-dragging={draggedId === task.id ? "" : undefined}
                  data-drop-before={target?.beforeTaskId === task.id ? "" : undefined}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", task.title);
                    setDraggedId(task.id);
                  }}
                  onDragEnd={endDrag}
                >
                  <button type="button" className="task-open" onClick={() => onOpenTask(task.id)}>
                    {task.title}
                  </button>
                  {task.priority !== "none" || task.dueDate !== null || task.assignee !== null ? (
                    <div className="task-card-meta">
                      {task.priority !== "none" ? (
                        <span data-priority={task.priority}>
                          {TASK_PRIORITY_LABELS[task.priority]}
                        </span>
                      ) : null}
                      <DueDate task={task} />
                      {task.assignee !== null ? (
                        <span
                          className="task-card-assignee"
                          title={resolveUser(task.assignee).displayName}
                        >
                          <UserAvatar avatar={resolveUser(task.assignee).avatar} size="xs" />
                          <span className="sr-only">
                            Assigned to {resolveUser(task.assignee).displayName}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            <AddTask status={status} onAdd={onAdd} />
          </section>
        );
      })}
    </div>
  );
}
