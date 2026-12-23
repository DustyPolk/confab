/**
 * Shared contract for Channel Projects and their Tasks: DTOs, limits, body
 * validators, the realtime payload guards, and the ordering rule used by both
 * the Workspace DO and the web client.
 *
 * A Project belongs to exactly one Channel, and Channel membership is its only
 * access boundary (ADR-0003). DMs have no Projects.
 */
import type { MessageAuthor } from "./api";
import { hasExactKeys, isAvatar } from "./avatar";
import { isProjectChart, type ProjectChart } from "./project-charts";

export const MAX_PROJECTS_PER_CHANNEL = 50;
export const MAX_TASKS_PER_PROJECT = 500;
export const PROJECT_NAME_MAX_LENGTH = 100;
export const TASK_TITLE_MAX_LENGTH = 200;
export const TASK_DESCRIPTION_MAX_LENGTH = 2_000;

/** Task statuses in board column order. */
export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  todo: "To do",
  in_progress: "In progress",
  blocked: "Blocked",
  done: "Done",
};

/** Task priorities from least to most urgent. */
export const TASK_PRIORITIES = ["none", "low", "medium", "high"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_PRIORITY_LABELS: Readonly<Record<TaskPriority, string>> = {
  none: "No priority",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/**
 * One Project with its derived Task counts. `version` grows with every change
 * to the Project or any of its Tasks, so clients can drop stale copies.
 */
export interface Project {
  id: string;
  conversationId: string;
  name: string;
  createdBy: MessageAuthor;
  createdAt: string;
  taskCount: number;
  doneTaskCount: number;
  /** Oldest first. */
  charts: ProjectChart[];
  version: number;
}

/** The Message a Task was made from, with what opening it takes. */
export interface TaskMessage {
  id: string;
  sequence: number;
  /** The Thread it is in, when it is a Reply. */
  rootMessageId: string | null;
  rootSequence: number | null;
  deleted: boolean;
}

/** One Task. `position` orders Tasks within one status, smallest first. */
export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: MessageAuthor | null;
  /** Calendar date (`YYYY-MM-DD`) with no time zone, or null. */
  dueDate: string | null;
  position: number;
  createdBy: MessageAuthor;
  createdAt: string;
  updatedAt: string;
  /** When the Task last became `done`; null in every other status. */
  completedAt: string | null;
  /** Null for a Task that was not made from a Message. */
  message: TaskMessage | null;
  version: number;
}

/** Response of GET /api/channels/:channelId/projects (oldest first). */
export interface ProjectListResponse {
  projects: Project[];
}

/** Response of project creation and rename, and of every Chart change. */
export interface ProjectResponse {
  project: Project;
}

/** Response of GET /api/projects/:projectId. */
export interface ProjectDetailResponse {
  project: Project;
  tasks: Task[];
}

export interface DeleteProjectResponse {
  projectId: string;
}

/** Response of Task creation and update. */
export interface TaskResponse {
  task: Task;
  project: Project;
}

export interface DeleteTaskResponse {
  taskId: string;
  project: Project;
}

/** `project.updated`: a Project was created, renamed, had a Chart changed, or (`project` null) deleted. */
export interface ProjectUpdatedPayload {
  conversationId: string;
  projectId: string;
  project: Project | null;
}

/** `task.updated`: a Task was created, changed, or (`task` null) deleted. */
export interface TaskUpdatedPayload {
  conversationId: string;
  projectId: string;
  taskId: string;
  task: Task | null;
  /** The Project after the change, with its new counts and version. */
  project: Project;
}

/** Orders Tasks by board column, then position, then ID as a stable tiebreak. */
export function compareTasks(a: Task, b: Task): number {
  return (
    TASK_STATUSES.indexOf(a.status) - TASK_STATUSES.indexOf(b.status) ||
    a.position - b.position ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return (TASK_STATUSES as readonly unknown[]).includes(value);
}

export function isTaskPriority(value: unknown): value is TaskPriority {
  return (TASK_PRIORITIES as readonly unknown[]).includes(value);
}

/** Whether `value` is a real calendar date written as `YYYY-MM-DD`. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

type Fields = Record<string, string>;
export type ProjectInputResult<T> = { ok: true; values: T } | { ok: false; fields: Fields };

function finish<T>(fields: Fields, values: T): ProjectInputResult<T> {
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, values };
}

function rejectUnknownFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  fields: Fields,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      fields[key] = "Unsupported field.";
    }
  }
}

/** One-line text: whitespace runs collapse to a single space. */
function readLine(
  value: unknown,
  field: string,
  label: string,
  max: number,
  fields: Fields,
): string {
  const line = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  const length = Array.from(line).length;
  if (length === 0) {
    fields[field] = `${label} is required.`;
  } else if (length > max) {
    fields[field] = `${label} must be at most ${max} characters.`;
  } else if (/\p{Cc}/u.test(line)) {
    fields[field] = `${label} must not contain control characters.`;
  }
  return line;
}

export interface ProjectInput {
  name: string;
}

/** Validates `{ name }` for Project creation and rename. */
export function validateProjectInput(
  raw: Record<string, unknown>,
): ProjectInputResult<ProjectInput> {
  const fields: Fields = {};
  rejectUnknownFields(raw, ["name"], fields);
  const name = readLine(raw.name, "name", "Project name", PROJECT_NAME_MAX_LENGTH, fields);
  return finish(fields, { name });
}

/** The Task fields a Member can set. */
export interface TaskFields {
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId: string | null;
  dueDate: string | null;
}

export type CreateTaskInput = Pick<TaskFields, "title"> &
  Partial<TaskFields> & {
    /** The Message the Task is made from. Only a new Task takes one. */
    messageId?: string;
  };

/**
 * A partial Task update. `beforeTaskId` places the Task directly before
 * another Task of the target status, or last when null. Leaving it out keeps
 * the place, or appends when the status changes.
 */
export type UpdateTaskInput = Partial<TaskFields> & { beforeTaskId?: string | null };

const TASK_FIELD_NAMES = [
  "title",
  "description",
  "status",
  "priority",
  "assigneeId",
  "dueDate",
] as const;

function readTaskFields(raw: Record<string, unknown>, fields: Fields): Partial<TaskFields> {
  const values: Partial<TaskFields> = {};
  if (raw.title !== undefined) {
    values.title = readLine(raw.title, "title", "Task title", TASK_TITLE_MAX_LENGTH, fields);
  }
  if (raw.description !== undefined) {
    const description = typeof raw.description === "string" ? raw.description.trim() : null;
    if (description === null) {
      fields.description = "Description must be text.";
    } else if (Array.from(description).length > TASK_DESCRIPTION_MAX_LENGTH) {
      fields.description = `Description must be at most ${TASK_DESCRIPTION_MAX_LENGTH} characters.`;
    } else {
      values.description = description;
    }
  }
  if (raw.status !== undefined) {
    if (isTaskStatus(raw.status)) {
      values.status = raw.status;
    } else {
      fields.status = "Choose a valid status.";
    }
  }
  if (raw.priority !== undefined) {
    if (isTaskPriority(raw.priority)) {
      values.priority = raw.priority;
    } else {
      fields.priority = "Choose a valid priority.";
    }
  }
  if (raw.assigneeId !== undefined) {
    if (raw.assigneeId === null || (typeof raw.assigneeId === "string" && raw.assigneeId !== "")) {
      values.assigneeId = raw.assigneeId;
    } else {
      fields.assigneeId = "Choose a Channel member or nobody.";
    }
  }
  if (raw.dueDate !== undefined) {
    if (raw.dueDate === null || isCalendarDate(raw.dueDate)) {
      values.dueDate = raw.dueDate;
    } else {
      fields.dueDate = "Enter a valid date.";
    }
  }
  return values;
}

export function validateCreateTaskInput(
  raw: Record<string, unknown>,
): ProjectInputResult<CreateTaskInput> {
  const fields: Fields = {};
  rejectUnknownFields(raw, [...TASK_FIELD_NAMES, "messageId"], fields);
  const values: CreateTaskInput = {
    title: "",
    ...readTaskFields({ ...raw, title: raw.title ?? "" }, fields),
  };
  if (isText(raw.messageId)) {
    values.messageId = raw.messageId;
  } else if (raw.messageId !== undefined) {
    fields.messageId = "Choose a Message.";
  }
  return finish(fields, values);
}

export function validateUpdateTaskInput(
  raw: Record<string, unknown>,
): ProjectInputResult<UpdateTaskInput> {
  const fields: Fields = {};
  rejectUnknownFields(raw, [...TASK_FIELD_NAMES, "beforeTaskId"], fields);
  const values: UpdateTaskInput = readTaskFields(raw, fields);
  if (raw.beforeTaskId !== undefined) {
    if (
      raw.beforeTaskId === null ||
      (typeof raw.beforeTaskId === "string" && raw.beforeTaskId !== "")
    ) {
      values.beforeTaskId = raw.beforeTaskId;
    } else {
      fields.beforeTaskId = "Choose a valid place.";
    }
  }
  if (Object.keys(raw).length === 0) {
    fields.task = "Nothing to update.";
  }
  return finish(fields, values);
}

const AUTHOR_KEYS = ["avatar", "displayName", "handle", "id"] as const;
const PROJECT_KEYS = [
  "charts",
  "conversationId",
  "createdAt",
  "createdBy",
  "doneTaskCount",
  "id",
  "name",
  "taskCount",
  "version",
] as const;
const TASK_KEYS = [
  "assignee",
  "completedAt",
  "createdAt",
  "createdBy",
  "description",
  "dueDate",
  "id",
  "message",
  "position",
  "priority",
  "projectId",
  "status",
  "title",
  "updatedAt",
  "version",
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isAuthor(value: unknown): value is MessageAuthor {
  return (
    isRecord(value) &&
    hasExactKeys(value, AUTHOR_KEYS) &&
    isText(value.id) &&
    isText(value.handle) &&
    isText(value.displayName) &&
    isAvatar(value.avatar)
  );
}

export function isProject(value: unknown): value is Project {
  return (
    isRecord(value) &&
    hasExactKeys(value, PROJECT_KEYS) &&
    isText(value.id) &&
    isText(value.conversationId) &&
    isText(value.name) &&
    isAuthor(value.createdBy) &&
    isText(value.createdAt) &&
    isCount(value.taskCount) &&
    isCount(value.doneTaskCount) &&
    Array.isArray(value.charts) &&
    value.charts.every(isProjectChart) &&
    isCount(value.version)
  );
}

function isTaskMessage(value: unknown): value is TaskMessage {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["deleted", "id", "rootMessageId", "rootSequence", "sequence"]) &&
    isText(value.id) &&
    isCount(value.sequence) &&
    typeof value.deleted === "boolean" &&
    (value.rootMessageId === null
      ? value.rootSequence === null
      : isText(value.rootMessageId) && isCount(value.rootSequence))
  );
}

export function isTask(value: unknown): value is Task {
  return (
    isRecord(value) &&
    hasExactKeys(value, TASK_KEYS) &&
    isText(value.id) &&
    isText(value.projectId) &&
    isText(value.title) &&
    typeof value.description === "string" &&
    isTaskStatus(value.status) &&
    isTaskPriority(value.priority) &&
    (value.assignee === null || isAuthor(value.assignee)) &&
    (value.dueDate === null || isCalendarDate(value.dueDate)) &&
    typeof value.position === "number" &&
    Number.isFinite(value.position) &&
    isAuthor(value.createdBy) &&
    isText(value.createdAt) &&
    isText(value.updatedAt) &&
    (value.completedAt === null || isText(value.completedAt)) &&
    (value.message === null || isTaskMessage(value.message)) &&
    isCount(value.version)
  );
}

export function isProjectUpdatedPayload(value: unknown): value is ProjectUpdatedPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["conversationId", "project", "projectId"]) &&
    isText(value.conversationId) &&
    isText(value.projectId) &&
    (value.project === null ||
      (isProject(value.project) &&
        value.project.id === value.projectId &&
        value.project.conversationId === value.conversationId))
  );
}

export function isTaskUpdatedPayload(value: unknown): value is TaskUpdatedPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["conversationId", "project", "projectId", "task", "taskId"]) &&
    isText(value.conversationId) &&
    isText(value.projectId) &&
    isText(value.taskId) &&
    isProject(value.project) &&
    value.project.id === value.projectId &&
    value.project.conversationId === value.conversationId &&
    (value.task === null ||
      (isTask(value.task) &&
        value.task.id === value.taskId &&
        value.task.projectId === value.projectId))
  );
}
