/**
 * Pure state rules for the Projects screens: folding realtime events and HTTP
 * responses into what is on screen without letting a stale copy win, and the
 * date and board-place helpers the views share.
 */
import type { MessageAuthor } from "../shared/api";
import {
  compareTasks,
  type Project,
  type Task,
  type TaskStatus,
  type TaskUpdatedPayload,
  type UpdateTaskInput,
} from "../shared/projects";
import type { ChartSettings } from "../shared/project-charts";
import type { RealtimeEvent } from "../shared/realtime";

export interface ProjectState {
  project: Project;
  /** Every Task of the Project in board order. */
  tasks: Task[];
}

function newerProject(current: Project, incoming: Project): Project {
  return incoming.version >= current.version ? incoming : current;
}

/** Applies a newer copy of the Project itself. */
export function applyProjectChange(state: ProjectState, project: Project): ProjectState {
  return { ...state, project: newerProject(state.project, project) };
}

/** Shows new Chart settings at once, before the server answers. */
export function applyChartSettings(
  state: ProjectState,
  chartId: string,
  settings: ChartSettings,
): ProjectState {
  const charts = state.project.charts.map((chart) =>
    chart.id === chartId ? { id: chart.id, ...settings } : chart,
  );
  return { ...state, project: { ...state.project, charts } };
}

/** Applies one created, changed, or deleted Task. An older Task version is ignored. */
export function applyTaskChange(
  state: ProjectState,
  change: Pick<TaskUpdatedPayload, "taskId" | "task" | "project">,
): ProjectState {
  const project = newerProject(state.project, change.project);
  const current = state.tasks.find((task) => task.id === change.taskId);
  if (
    change.task !== null &&
    current !== undefined &&
    current.version > change.task.version
  ) {
    return { ...state, project };
  }
  const others = state.tasks.filter((task) => task.id !== change.taskId);
  return {
    project,
    tasks: change.task === null ? others : [...others, change.task].sort(compareTasks),
  };
}

/** The open Project after an event, or null when the event deleted it. */
export function applyProjectEvent(state: ProjectState, event: RealtimeEvent): ProjectState | null {
  if (event.type === "task.updated" && event.payload.projectId === state.project.id) {
    return applyTaskChange(state, event.payload);
  }
  if (event.type === "project.updated" && event.payload.projectId === state.project.id) {
    return event.payload.project === null
      ? null
      : applyProjectChange(state, event.payload.project);
  }
  if (event.type === "message.deleted") {
    const { id } = event.payload.message;
    return state.tasks.some(({ message }) => message?.id === id && !message.deleted)
      ? {
          ...state,
          tasks: state.tasks.map((task) =>
            task.message?.id === id
              ? { ...task, message: { ...task.message, deleted: true } }
              : task,
          ),
        }
      : state;
  }
  return state;
}

/** A Channel's Project list after an event. */
export function applyProjectListEvent(
  projects: readonly Project[],
  channelId: string,
  event: RealtimeEvent,
): readonly Project[] {
  if (
    (event.type !== "project.updated" && event.type !== "task.updated") ||
    event.payload.conversationId !== channelId
  ) {
    return projects;
  }
  const { project, projectId } = event.payload;
  if (project === null) {
    return projects.filter((entry) => entry.id !== projectId);
  }
  return upsertProject(projects, project);
}

export function upsertProject(projects: readonly Project[], project: Project): readonly Project[] {
  return projects.some((entry) => entry.id === project.id)
    ? projects.map((entry) => (entry.id === project.id ? newerProject(entry, project) : entry))
    : [...projects, project];
}

/** Shows an edit at once, before the server answers. The version stays, so the answer wins. */
export function applyOptimisticUpdate(
  state: ProjectState,
  taskId: string,
  input: UpdateTaskInput,
  members: readonly MessageAuthor[],
): ProjectState {
  const task = state.tasks.find((entry) => entry.id === taskId);
  if (task === undefined) {
    return state;
  }
  const { beforeTaskId, assigneeId, ...fields } = input;
  const next: Task = { ...task, ...fields };
  if (assigneeId !== undefined) {
    next.assignee =
      members.find((member) => member.id === assigneeId) ??
      (task.assignee?.id === assigneeId ? task.assignee : null);
  }
  if (beforeTaskId !== undefined || next.status !== task.status) {
    next.position = localPosition(state.tasks, next, beforeTaskId ?? null);
  }
  return {
    ...state,
    tasks: [...state.tasks.filter((entry) => entry.id !== taskId), next].sort(compareTasks),
  };
}

function localPosition(tasks: readonly Task[], moved: Task, beforeTaskId: string | null): number {
  const column = tasks.filter((task) => task.status === moved.status && task.id !== moved.id);
  const index = column.findIndex((task) => task.id === beforeTaskId);
  if (index === -1) {
    return (column.at(-1)?.position ?? 0) + 1;
  }
  const next = column[index]!.position;
  return index === 0 ? next - 1 : (column[index - 1]!.position + next) / 2;
}

/** Whether dropping a Task there would leave the board as it is. */
export function isSamePlace(
  tasks: readonly Task[],
  taskId: string,
  status: TaskStatus,
  beforeTaskId: string | null,
): boolean {
  const column = tasks.filter((task) => task.status === status);
  const index = column.findIndex((task) => task.id === taskId);
  return (
    index !== -1 && (beforeTaskId === taskId || (column[index + 1]?.id ?? null) === beforeTaskId)
  );
}

/** Today's calendar date in the Member's own time zone, as `YYYY-MM-DD`. */
export function todayDate(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function isOverdue(task: Pick<Task, "dueDate" | "status">, today = todayDate()): boolean {
  return task.dueDate !== null && task.status !== "done" && task.dueDate < today;
}

const DAYS_PER_CALENDAR = 42;

/** The six weeks a calendar shows for `month` (`YYYY-MM`), as dates, starting on a Sunday. */
export function calendarDays(month: string): string[] {
  const first = new Date(`${month}-01T00:00:00.000Z`);
  return Array.from({ length: DAYS_PER_CALENDAR }, (_, index) => {
    const day = new Date(first);
    day.setUTCDate(1 - first.getUTCDay() + index);
    return day.toISOString().slice(0, 10);
  });
}

/** The month `offset` months after `month`, both as `YYYY-MM`. */
export function shiftMonth(month: string, offset: number): string {
  const first = new Date(`${month}-01T00:00:00.000Z`);
  first.setUTCMonth(first.getUTCMonth() + offset);
  return first.toISOString().slice(0, 7);
}

/** Formats a calendar date without shifting it across time zones. */
export function formatDueDate(dueDate: string): string {
  return new Date(`${dueDate}T00:00:00.000Z`).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}
