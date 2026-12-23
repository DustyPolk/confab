import { useRef, useState, type ReactNode, type RefObject } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import {
  PROJECT_NAME_MAX_LENGTH,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  TASK_TITLE_MAX_LENGTH,
  type TaskStatus,
  type UpdateTaskInput,
} from "../shared/projects";
import type { ProjectViewMode } from "../shared/routes";
import { ApiRequestError } from "./api";
import { useIsArchived } from "./archived";
import { canDeleteContent } from "./content-capabilities";
import { ContentHeading } from "./ContentHeading";
import {
  BoardIcon,
  CalendarIcon,
  ChartIcon,
  ChevronLeftIcon,
  PlusIcon,
  PriorityIcon,
  ProjectIcon,
  SidePeekIcon,
  StatusIcon,
  TableIcon,
  TitleIcon,
  UsersIcon,
} from "./Icons";
import { isPhoneLayout, usePhoneLayout } from "./phone-layout";
import { ProjectCharts } from "./ProjectCharts";
import { isSamePlace, type ProjectState } from "./project-state";
import { deleteProject } from "./projects-api";
import { HOME_PATH, channelPath, channelProjectsPath, handleSpaLinkClick } from "./router";
import {
  AssigneeField,
  DueDateField,
  DueDateLabel,
  MoveField,
  PersonLabel,
  PriorityField,
  PriorityTag,
  StatusField,
  StatusTag,
} from "./TaskFieldControls";
import { TaskPage } from "./TaskPage";
import type { AccessEndHandlers } from "./live-resource";
import { useOpenProject } from "./use-projects";
import { useTouchDrag } from "./use-touch-drag";

export interface ProjectViewProps extends AccessEndHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  projectId: string;
  view: ProjectViewMode;
  /** The Task open beside the Project. The address holds it, so that it can be linked to. */
  openTaskId: string | null;
  /** The Channel's members, or null while they are not known. */
  members: readonly MemberDirectoryEntry[] | null;
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
}

const NO_MEMBERS: readonly MemberDirectoryEntry[] = [];

const VIEWS: ReadonlyArray<{ mode: ProjectViewMode; label: string; icon: ReactNode }> = [
  { mode: "table", label: "Table", icon: <TableIcon size={16} /> },
  { mode: "board", label: "Board", icon: <BoardIcon size={16} /> },
  { mode: "charts", label: "Charts", icon: <ChartIcon size={16} /> },
];

/** One open Project as a table, a board, or charts, with inline Task creation. */
export function ProjectView({
  channel,
  session,
  projectId,
  view,
  openTaskId,
  members,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: ProjectViewProps): React.JSX.Element {
  const archived = useIsArchived();
  const assignees = members ?? NO_MEMBERS;
  const open = useOpenProject(projectId, assignees, { onSignedOut, onAccessLost });
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingChartId, setEditingChartId] = useState<string | null>(null);
  const newTask = useRef<HTMLInputElement>(null);
  const listPath = channelProjectsPath(channel.slug);

  function show(mode: ProjectViewMode, taskId: string | null): void {
    onNavigate(channelProjectsPath(channel.slug, projectId, mode, taskId), { replace: true });
  }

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
  const canDelete = canDeleteContent(project.createdBy, { session, channel, members });
  /** Adds a Chart and opens its settings. */
  function addChart(): void {
    void attempt(async () => {
      const id = await open.addChart({ type: "column", groupBy: "priority", splitBy: null });
      // Scrolling closes an open popup, so the settings wait until the Chart is in view.
      requestAnimationFrame(() => {
        document.getElementById(id ?? "")?.scrollIntoView({ block: "nearest" });
        requestAnimationFrame(() => setEditingChartId(id));
      });
    });
  }
  /** Puts the cursor in the board column that fills a phone's screen, or else in the first field. */
  function startTask(): void {
    const middle = window.innerWidth / 2;
    const column = [...document.querySelectorAll(".task-column")].find((element) => {
      const { left, right } = element.getBoundingClientRect();
      return left <= middle && middle < right;
    });
    const inColumn = isPhoneLayout() ? column?.querySelector<HTMLInputElement>(".task-add input") : null;
    (inColumn ?? newTask.current)?.focus();
  }
  const viewProps: TaskViewProps = {
    state,
    members: assignees,
    openTaskId,
    newTask,
    onEdit: (taskId, input) => {
      void attempt(() => open.editTask(taskId, input));
    },
    onAdd: (title, status) => attempt(() => open.addTask({ title, status })),
    onOpenTask: (taskId) => show(view, taskId),
  };

  return (
    <section
      className="projects projects--open"
      aria-labelledby="content-heading"
      data-testid="project-view"
    >
      <div className="project-head">
        {backLink}
        <ContentHeading
          noun="project"
          icon={<ProjectIcon size={30} className="project-icon" />}
          name={project.name}
          maxLength={PROJECT_NAME_MAX_LENGTH}
          loses={
            project.taskCount > 0
              ? `its ${project.taskCount} ${project.taskCount === 1 ? "task" : "tasks"}`
              : null
          }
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
          {VIEWS.map(({ mode, label, icon }) => (
            <button
              key={mode}
              type="button"
              className="project-view-option"
              aria-pressed={view === mode}
              onClick={() => show(mode, openTaskId)}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}
          {archived ? null : (
            <button
              type="button"
              className="button button--primary project-new"
              aria-label={view === "charts" ? "New chart" : "New task"}
              onClick={view === "charts" ? addChart : startTask}
            >
              <PlusIcon size={24} />
              <span>New</span>
            </button>
          )}
        </div>
      </div>
      {open.error !== null || actionError !== null ? (
        <div className="alert alert--error project-alert" role="alert">
          {actionError ?? open.error}
        </div>
      ) : null}

      {view === "charts" ? (
        <ProjectCharts
          charts={project.charts}
          tasks={state.tasks}
          editingId={editingChartId}
          onEditing={setEditingChartId}
          onAdd={addChart}
          onChange={(chartId, settings) => {
            void attempt(() => open.editChart(chartId, settings));
          }}
          onDelete={(chartId) => {
            void attempt(() => open.removeChart(chartId));
          }}
        />
      ) : view === "board" ? (
        <TaskBoard {...viewProps} />
      ) : (
        <TaskTable {...viewProps} />
      )}

      {openTask !== null ? (
        <TaskPage
          key={openTask.id}
          task={openTask}
          members={assignees}
          conversationPath={channel.isGeneral ? HOME_PATH : channelPath(channel.slug)}
          onNavigate={onNavigate}
          onEdit={(input) => attempt(() => open.editTask(openTask.id, input))}
          onDelete={() => attempt(() => open.removeTask(openTask.id))}
          onClose={() => show(view, null)}
        />
      ) : null}
    </section>
  );
}

interface TaskViewProps {
  state: ProjectState;
  members: readonly MemberDirectoryEntry[];
  openTaskId: string | null;
  /** The field that the Project's "New" button puts the cursor in. */
  newTask: RefObject<HTMLInputElement | null>;
  onEdit: (taskId: string, input: UpdateTaskInput) => void;
  onAdd: (title: string, status: TaskStatus) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
}

/** A one-line form that keeps focus, so several Tasks can be typed in a row. */
function AddTask({
  status,
  inputRef,
  onAdd,
}: {
  status: TaskStatus;
  inputRef?: RefObject<HTMLInputElement | null>;
  onAdd: TaskViewProps["onAdd"];
}): React.JSX.Element | null {
  const archived = useIsArchived();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  if (archived) {
    return null;
  }
  return (
    <form
      className="task-add"
      // The plus sign and the empty space beside the field look tappable too.
      onClick={(event) => {
        if (!(event.target instanceof HTMLButtonElement)) {
          event.currentTarget.querySelector("input")?.focus();
        }
      }}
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
      <PlusIcon size={16} />
      <input
        ref={inputRef}
        aria-label={`Add a task to ${TASK_STATUS_LABELS[status]}`}
        placeholder="New task"
        value={title}
        maxLength={TASK_TITLE_MAX_LENGTH}
        autoComplete="off"
        enterKeyHint="done"
        onChange={(event) => setTitle(event.target.value)}
      />
      {title.trim() === "" ? null : (
        <button
          type="submit"
          className="task-add-submit"
          disabled={busy}
          // Keeps the field focused, so the keyboard stays open for the next one.
          onMouseDown={(event) => event.preventDefault()}
        >
          Add
        </button>
      )}
    </form>
  );
}

const TABLE_COLUMNS: ReadonlyArray<{ name: string; icon: ReactNode }> = [
  { name: "Task name", icon: <TitleIcon size={16} /> },
  { name: "Status", icon: <StatusIcon size={16} /> },
  { name: "Assignee", icon: <UsersIcon size={16} /> },
  { name: "Due", icon: <CalendarIcon size={16} /> },
  { name: "Priority", icon: <PriorityIcon size={16} /> },
];

function TaskTable({
  state,
  members,
  openTaskId,
  newTask,
  onEdit,
  onAdd,
  onOpenTask,
}: TaskViewProps): React.JSX.Element {
  const { taskCount, doneTaskCount } = state.project;
  return (
    <div className="task-table-scroll">
      <table className="task-table">
        <thead>
          <tr>
            {TABLE_COLUMNS.map(({ name, icon }) => (
              <th key={name} scope="col">
                <span className="column-name">
                  {icon}
                  {name}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {state.tasks.map((task) => (
            <tr
              key={task.id}
              data-testid="task-row"
              data-open={task.id === openTaskId ? "" : undefined}
            >
              <th scope="row">
                <button type="button" className="task-name" onClick={() => onOpenTask(task.id)}>
                  <span className="task-name-text">{task.title}</span>
                  <span className="task-name-open" aria-hidden="true">
                    <SidePeekIcon size={13} />
                    Open
                  </span>
                </button>
              </th>
              <td>
                <StatusField
                  label={`Status of ${task.title}`}
                  value={task.status}
                  onChange={(status) => onEdit(task.id, { status })}
                />
              </td>
              <td>
                <AssigneeField
                  label={`Assignee of ${task.title}`}
                  current={task.assignee}
                  members={members}
                  onChange={(assigneeId) => onEdit(task.id, { assigneeId })}
                />
              </td>
              <td>
                <DueDateField
                  label={`Due date of ${task.title}`}
                  task={task}
                  onChange={(dueDate) => onEdit(task.id, { dueDate })}
                />
              </td>
              <td>
                <PriorityField
                  label={`Priority of ${task.title}`}
                  value={task.priority}
                  onChange={(priority) => onEdit(task.id, { priority })}
                />
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={TABLE_COLUMNS.length}>
              <AddTask status="todo" inputRef={newTask} onAdd={onAdd} />
            </td>
          </tr>
          {taskCount > 0 ? (
            <tr className="task-table-totals">
              <td>
                Count <b>{taskCount}</b>
              </td>
              <td colSpan={TABLE_COLUMNS.length - 1}>
                Complete{" "}
                <b>
                  {doneTaskCount}/{taskCount}
                </b>
              </td>
            </tr>
          ) : null}
        </tfoot>
      </table>
    </div>
  );
}

interface DropPlace {
  status: TaskStatus;
  beforeTaskId: string | null;
}

/**
 * The board. Cards move by drag and drop, or by touch after a short press; the
 * status of an open Task is the way to move one by keyboard.
 */
function TaskBoard({
  state,
  openTaskId,
  newTask,
  onEdit,
  onAdd,
  onOpenTask,
}: TaskViewProps): React.JSX.Element {
  const archived = useIsArchived();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [place, setPlace] = useState<DropPlace | null>(null);

  const board = useRef<HTMLDivElement>(null);
  const isPhone = usePhoneLayout();

  /** The place at a height in a column: before the first card whose middle is below it. */
  function placeAt(column: HTMLElement, y: number, status: TaskStatus): DropPlace {
    for (const card of column.querySelectorAll<HTMLElement>("[data-task-id]")) {
      const box = card.getBoundingClientRect();
      if (y < box.top + box.height / 2) {
        return { status, beforeTaskId: card.dataset.taskId ?? null };
      }
    }
    return { status, beforeTaskId: null };
  }

  function endDrag(): void {
    setDraggedId(null);
    setPlace(null);
  }

  function drop(taskId: string, { status, beforeTaskId }: DropPlace): void {
    if (!isSamePlace(state.tasks, taskId, status, beforeTaskId)) {
      onEdit(taskId, { status, beforeTaskId });
    }
  }

  /** The place under a finger, or null outside every column. */
  function placeUnder({ x, y }: { x: number; y: number }): DropPlace | null {
    const column = document.elementFromPoint(x, y)?.closest<HTMLElement>(".task-column");
    const status = TASK_STATUSES.find((entry) => entry === column?.dataset.status);
    return column == null || status === undefined ? null : placeAt(column, y, status);
  }

  useTouchDrag(board, {
    onPickUp: setDraggedId,
    onMove: (point) => {
      const next = placeUnder(point);
      if (place?.status !== next?.status || place?.beforeTaskId !== next?.beforeTaskId) {
        setPlace(next);
      }
    },
    onDrop: (point) => {
      const target = placeUnder(point);
      if (draggedId !== null && target !== null) {
        drop(draggedId, target);
      }
      endDrag();
    },
    onCancel: endDrag,
  });

  return (
    <div className="task-board" ref={board}>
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
              const next = placeAt(event.currentTarget, event.clientY, status);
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
              drop(draggedId, placeAt(event.currentTarget, event.clientY, status));
              endDrag();
            }}
          >
            <div className="task-lane">
              <h4 className="task-column-head">
                <StatusTag status={status} />
                <span className="task-column-count">{tasks.length}</span>
              </h4>
              <ul className="task-cards">
                {tasks.map((task) => (
                  <li
                    key={task.id}
                    className="task-card"
                    data-testid="task-card"
                    data-task-id={task.id}
                    data-open={task.id === openTaskId ? "" : undefined}
                    data-dragging={draggedId === task.id ? "" : undefined}
                    data-drop-before={target?.beforeTaskId === task.id ? "" : undefined}
                    draggable={!archived}
                    onClick={() => onOpenTask(task.id)}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", task.title);
                      setDraggedId(task.id);
                    }}
                    onDragEnd={endDrag}
                  >
                    {/* Not a <button>: Firefox will not start a drag from inside one. */}
                    <span
                      className="task-card-title"
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onOpenTask(task.id);
                        }
                      }}
                    >
                      {task.title}
                    </span>
                    {task.assignee !== null ? <PersonLabel person={task.assignee} /> : null}
                    <PriorityTag priority={task.priority} />
                    <DueDateLabel task={task} />
                    {/* The next column is off the screen, so a card can also be moved without dragging. */}
                    {isPhone && !archived ? (
                      <div className="task-card-move" onClick={(event) => event.stopPropagation()}>
                        <MoveField
                          label={`Move ${task.title}`}
                          value={task.status}
                          onChange={(next) => onEdit(task.id, { status: next })}
                        />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              <AddTask
                status={status}
                inputRef={status === "todo" ? newTask : undefined}
                onAdd={onAdd}
              />
            </div>
          </section>
        );
      })}
    </div>
  );
}
