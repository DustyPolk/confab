/**
 * Channel Projects and Tasks against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Who may reach,
 * change, and delete a Project, and the write throttle, come from
 * `channel-content`. What is a Project's own:
 * - Any Channel member can create, change, and delete Tasks. A Task is reached
 *   by its own ID, and otherwise checked as part of its Project.
 * - Any Channel member can add, change, and delete Charts.
 * - A Task can be assigned only to a current Channel member. An assignee who
 *   leaves later stays on the Task until someone changes it.
 * - A Task can be made from a live Message in the Project's Channel. The link
 *   never changes, and outlives the Message.
 */
import { isBot } from "../../shared/bots";
import {
  MAX_PROJECTS_PER_CHANNEL,
  MAX_TASKS_PER_PROJECT,
  compareTasks,
  type CreateTaskInput,
  type Project,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type UpdateTaskInput,
} from "../../shared/projects";
import {
  MAX_CHARTS_PER_PROJECT,
  type ChartSettings,
  type ProjectChart,
} from "../../shared/project-charts";
import type { RateLimitConfig } from "../config";
import {
  admitToChannel,
  admitToContent,
  canDelete,
  checkChannelAccess,
  isChannelMember,
  openContent,
  toPerson,
  type AccessFailure,
  type Archived,
  type ContentAccess,
  type RateLimited,
} from "./channel-content";
import { projectWriteRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** Distance between neighboring Tasks after an append or a renumbering. */
const POSITION_STEP = 1024;
/** Below this gap a midpoint could collide, so the column is renumbered first. */
const POSITION_MIN_GAP = 1e-6;

type ProjectRow = {
  id: string;
  conversation_id: string;
  name: string;
  created_at: string;
  version: number;
  charts: string;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
  task_count: number;
  done_task_count: number;
};

const PROJECT_SELECT = `SELECT
    p.id, p.conversation_id, p.name, p.created_at, p.version, p.charts,
    u.id AS creator_id,
    u.handle AS creator_handle,
    u.display_name AS creator_display_name,
    u.avatar_id AS creator_avatar_id,
    (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id) AS task_count,
    (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'done')
      AS done_task_count
  FROM projects p
  JOIN users u ON u.id = p.created_by`;

type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  due_date: string | null;
  position: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  version: number;
  assignee_id: string | null;
  assignee_handle: string | null;
  assignee_display_name: string | null;
  assignee_avatar_id: string | null;
  message_id: string | null;
  message_sequence: number | null;
  message_deleted_at: string | null;
  message_root_id: string | null;
  message_root_sequence: number | null;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
};

const TASK_SELECT = `SELECT
    t.id, t.project_id, t.title, t.description, t.status, t.priority, t.due_date,
    t.position, t.created_at, t.updated_at, t.completed_at, t.version,
    t.assignee_id,
    a.handle AS assignee_handle,
    a.display_name AS assignee_display_name,
    a.avatar_id AS assignee_avatar_id,
    t.message_id,
    m.sequence AS message_sequence,
    m.deleted_at AS message_deleted_at,
    m.root_message_id AS message_root_id,
    r.sequence AS message_root_sequence,
    c.id AS creator_id,
    c.handle AS creator_handle,
    c.display_name AS creator_display_name,
    c.avatar_id AS creator_avatar_id
  FROM tasks t
  JOIN users c ON c.id = t.created_by
  LEFT JOIN users a ON a.id = t.assignee_id
  LEFT JOIN messages m ON m.id = t.message_id
  LEFT JOIN messages r ON r.id = m.root_message_id`;

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    taskCount: Number(row.task_count),
    doneTaskCount: Number(row.done_task_count),
    charts: JSON.parse(row.charts) as ProjectChart[],
    version: Number(row.version),
  };
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    assignee:
      row.assignee_id === null
        ? null
        : toPerson(
            row.assignee_id,
            row.assignee_handle!,
            row.assignee_display_name!,
            row.assignee_avatar_id,
          ),
    dueDate: row.due_date,
    position: Number(row.position),
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    message:
      row.message_id === null
        ? null
        : {
            id: row.message_id,
            sequence: Number(row.message_sequence),
            rootMessageId: row.message_root_id,
            rootSequence:
              row.message_root_sequence === null ? null : Number(row.message_root_sequence),
            deleted: row.message_deleted_at !== null,
          },
    version: Number(row.version),
  };
}

function findProject(sql: DomainSqlStorage, projectId: string): Project | null {
  const row = sql
    .exec<ProjectRow>(`${PROJECT_SELECT} WHERE p.id = ?`, projectId)
    .toArray()[0];
  return row === undefined ? null : toProject(row);
}

function readProject(sql: DomainSqlStorage, projectId: string): Project {
  const project = findProject(sql, projectId);
  if (project === null) {
    throw new Error("Project write did not leave a readable Project.");
  }
  return project;
}

function findTask(sql: DomainSqlStorage, taskId: string): Task | null {
  const row = sql.exec<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, taskId).toArray()[0];
  return row === undefined ? null : toTask(row);
}

function readTask(sql: DomainSqlStorage, taskId: string): Task {
  const task = findTask(sql, taskId);
  if (task === null) {
    throw new Error("Task write did not leave a readable Task.");
  }
  return task;
}

const PROJECTS: ContentAccess<Project> = {
  writeBucket: projectWriteRateLimitBucket,
  find: findProject,
};

/** Tasks by their own ID, each with the Project it belongs to. */
const TASKS: ContentAccess<{ conversationId: string; task: Task; project: Project }> = {
  writeBucket: projectWriteRateLimitBucket,
  find(sql, id) {
    const task = findTask(sql, id);
    const project = task === null ? null : findProject(sql, task.projectId);
    return task === null || project === null
      ? null
      : { conversationId: project.conversationId, task, project };
  },
};

function touchProject(sql: DomainSqlStorage, projectId: string): void {
  sql.exec("UPDATE projects SET version = version + 1 WHERE id = ?", projectId);
}

export interface ListProjectsInput {
  actingUserId: string;
  conversationId: string;
}

export type ListProjectsResult = { status: "ok"; projects: Project[] } | AccessFailure;

export function listProjects(
  sql: DomainSqlStorage,
  input: ListProjectsInput,
): ListProjectsResult {
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const rows = sql
    .exec<ProjectRow>(
      `${PROJECT_SELECT} WHERE p.conversation_id = ? ORDER BY p.created_at, p.id`,
      input.conversationId,
    )
    .toArray();
  return { status: "ok", projects: rows.map(toProject) };
}

export interface CreateProjectInput {
  actingUserId: string;
  conversationId: string;
  projectId: string;
  name: string;
}

export type CreateProjectResult =
  | { status: "ok"; project: Project }
  | { status: "limit_reached" }
  | AccessFailure
  | RateLimited
  | Archived;

export function createProject(
  sql: DomainSqlStorage,
  input: CreateProjectInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CreateProjectResult {
  const access = admitToChannel(sql, PROJECTS, input, rateLimit, nowMs);
  if (access.status !== "allowed") {
    return access;
  }
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM projects WHERE conversation_id = ?",
      input.conversationId,
    )
    .one();
  if (Number(count) >= MAX_PROJECTS_PER_CHANNEL) {
    return { status: "limit_reached" };
  }
  sql.exec(
    `INSERT INTO projects (id, conversation_id, name, created_by, created_at, version)
     VALUES (?, ?, ?, ?, ?, 1)`,
    input.projectId,
    input.conversationId,
    input.name,
    input.actingUserId,
    new Date(nowMs).toISOString(),
  );
  return { status: "ok", project: readProject(sql, input.projectId) };
}

export interface ProjectRefInput {
  actingUserId: string;
  projectId: string;
}

export type GetProjectResult = { status: "ok"; project: Project; tasks: Task[] } | AccessFailure;

export function getProject(sql: DomainSqlStorage, input: ProjectRefInput): GetProjectResult {
  const { actingUserId, projectId } = input;
  const open = openContent(sql, PROJECTS, { actingUserId, id: projectId });
  if (open.status !== "ok") {
    return open;
  }
  const rows = sql
    .exec<TaskRow>(
      `${TASK_SELECT} WHERE t.project_id = ?`,
      projectId,
    )
    .toArray();
  return { status: "ok", project: open.item, tasks: rows.map(toTask).sort(compareTasks) };
}

export interface RenameProjectInput extends ProjectRefInput {
  name: string;
}

export type RenameProjectResult =
  | { status: "ok"; project: Project }
  | AccessFailure
  | RateLimited
  | Archived;

export function renameProject(
  sql: DomainSqlStorage,
  input: RenameProjectInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameProjectResult {
  const { actingUserId, projectId } = input;
  const open = admitToContent(sql, PROJECTS, { actingUserId, id: projectId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  sql.exec(
    "UPDATE projects SET name = ?, version = version + 1 WHERE id = ?",
    input.name,
    projectId,
  );
  return { status: "ok", project: readProject(sql, projectId) };
}

/** `add` appends a Chart, `update` replaces its settings, and `remove` deletes it. */
export type ChartChange =
  | { kind: "add" | "update"; chartId: string; settings: ChartSettings }
  | { kind: "remove"; chartId: string };

export interface ChangeChartInput extends ProjectRefInput {
  change: ChartChange;
}

export type ChangeChartResult =
  | { status: "ok"; project: Project }
  | { status: "limit_reached" }
  | { status: "chart_not_found" }
  | AccessFailure
  | RateLimited
  | Archived;

export function changeChart(
  sql: DomainSqlStorage,
  input: ChangeChartInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): ChangeChartResult {
  const { actingUserId, projectId } = input;
  const open = admitToContent(sql, PROJECTS, { actingUserId, id: projectId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const project = open.item;
  const { change } = input;
  let { charts } = project;
  if (change.kind === "add") {
    if (charts.length >= MAX_CHARTS_PER_PROJECT) {
      return { status: "limit_reached" };
    }
    charts = [...charts, { id: change.chartId, ...change.settings }];
  } else if (!charts.some((chart) => chart.id === change.chartId)) {
    return { status: "chart_not_found" };
  } else if (change.kind === "update") {
    charts = charts.map((chart) =>
      chart.id === change.chartId ? { id: chart.id, ...change.settings } : chart,
    );
  } else {
    charts = charts.filter((chart) => chart.id !== change.chartId);
  }
  sql.exec(
    "UPDATE projects SET charts = ?, version = version + 1 WHERE id = ?",
    JSON.stringify(charts),
    projectId,
  );
  return { status: "ok", project: readProject(sql, projectId) };
}

export type DeleteProjectResult =
  | { status: "ok"; projectId: string; conversationId: string }
  | { status: "not_allowed" }
  | AccessFailure
  | RateLimited
  | Archived;

/** Deletes a Project with all of its Tasks. */
export function deleteProject(
  sql: DomainSqlStorage,
  input: ProjectRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteProjectResult {
  const { actingUserId, projectId } = input;
  const open = admitToContent(sql, PROJECTS, { actingUserId, id: projectId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  if (!canDelete(sql, open, actingUserId)) {
    return { status: "not_allowed" };
  }
  sql.exec("DELETE FROM tasks WHERE project_id = ?", projectId);
  sql.exec("DELETE FROM projects WHERE id = ?", projectId);
  return { status: "ok", projectId, conversationId: open.item.conversationId };
}

/** The end of one status column. */
function appendPosition(sql: DomainSqlStorage, projectId: string, status: TaskStatus): number {
  const { last } = sql
    .exec<{ last: number | null }>(
      "SELECT MAX(position) AS last FROM tasks WHERE project_id = ? AND status = ?",
      projectId,
      status,
    )
    .one();
  return last === null ? POSITION_STEP : Number(last) + POSITION_STEP;
}

export interface CreateTaskDomainInput extends ProjectRefInput {
  taskId: string;
  fields: CreateTaskInput;
}

export type TaskWriteResult =
  | {
      status: "ok";
      task: Task;
      project: Project;
      /** Other Tasks whose position changed because their column was renumbered. */
      renumbered: Task[];
    }
  | { status: "limit_reached" }
  | { status: "assignee_not_member" }
  | { status: "message_not_found" }
  | { status: "place_not_found" }
  | AccessFailure
  | RateLimited
  | Archived;

/** A current member of the Channel who is a person. */
function canBeAssigned(sql: DomainSqlStorage, conversationId: string, userId: string): boolean {
  return !isBot(userId) && isChannelMember(sql, conversationId, userId);
}

function isLiveMessage(sql: DomainSqlStorage, conversationId: string, messageId: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? AND deleted_at IS NULL",
        messageId,
        conversationId,
      )
      .toArray().length > 0
  );
}

export function createTask(
  sql: DomainSqlStorage,
  input: CreateTaskDomainInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): TaskWriteResult {
  const { actingUserId, projectId } = input;
  const open = admitToContent(sql, PROJECTS, { actingUserId, id: projectId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const project = open.item;
  if (project.taskCount >= MAX_TASKS_PER_PROJECT) {
    return { status: "limit_reached" };
  }
  const { fields } = input;
  const assigneeId = fields.assigneeId ?? null;
  if (assigneeId !== null && !canBeAssigned(sql, project.conversationId, assigneeId)) {
    return { status: "assignee_not_member" };
  }
  const messageId = fields.messageId ?? null;
  if (messageId !== null && !isLiveMessage(sql, project.conversationId, messageId)) {
    return { status: "message_not_found" };
  }
  const status = fields.status ?? "todo";
  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO tasks (
       id, project_id, title, description, status, priority, assignee_id, due_date,
       position, created_by, created_at, updated_at, completed_at, message_id, version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    input.taskId,
    projectId,
    fields.title,
    fields.description ?? "",
    status,
    fields.priority ?? "none",
    assigneeId,
    fields.dueDate ?? null,
    appendPosition(sql, projectId, status),
    actingUserId,
    now,
    now,
    status === "done" ? now : null,
    messageId,
  );
  touchProject(sql, projectId);
  return {
    status: "ok",
    task: readTask(sql, input.taskId),
    project: readProject(sql, projectId),
    renumbered: [],
  };
}

type Slot = { id: string; position: number };

/**
 * The position that puts `taskId` directly before `beforeTaskId` in a column,
 * or last when it is null. Repeated drops into one gap halve it each time, so
 * a gap that has become too small renumbers the column first.
 */
function placeTask(
  sql: DomainSqlStorage,
  projectId: string,
  status: TaskStatus,
  taskId: string,
  beforeTaskId: string | null,
): { position: number; renumberedIds: string[] } | null {
  const column = sql
    .exec<Slot>(
      `SELECT id, position FROM tasks
        WHERE project_id = ? AND status = ? AND id != ?
        ORDER BY position, id`,
      projectId,
      status,
      taskId,
    )
    .toArray();
  if (beforeTaskId === null) {
    const last = column.at(-1);
    return {
      position: last === undefined ? POSITION_STEP : Number(last.position) + POSITION_STEP,
      renumberedIds: [],
    };
  }
  const index = column.findIndex((slot) => slot.id === beforeTaskId);
  if (index === -1) {
    return null;
  }
  const next = Number(column[index]!.position);
  const previous = index === 0 ? next - 2 * POSITION_STEP : Number(column[index - 1]!.position);
  if (next - previous >= POSITION_MIN_GAP) {
    return { position: (previous + next) / 2, renumberedIds: [] };
  }
  column.forEach((slot, slotIndex) => {
    sql.exec(
      "UPDATE tasks SET position = ?, version = version + 1 WHERE id = ?",
      (slotIndex + 1) * POSITION_STEP,
      slot.id,
    );
  });
  return {
    position: (index + 0.5) * POSITION_STEP,
    renumberedIds: column.map((slot) => slot.id),
  };
}

export interface TaskRefInput {
  actingUserId: string;
  taskId: string;
}

export interface UpdateTaskDomainInput extends TaskRefInput {
  fields: UpdateTaskInput;
}

/** Changes only the given fields, so two Members editing different fields both win. */
export function updateTask(
  sql: DomainSqlStorage,
  input: UpdateTaskDomainInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): TaskWriteResult {
  const { actingUserId, taskId } = input;
  const open = admitToContent(sql, TASKS, { actingUserId, id: taskId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { task, project } = open.item;

  const { fields } = input;
  const currentAssigneeId = task.assignee?.id ?? null;
  const assigneeId = fields.assigneeId === undefined ? currentAssigneeId : fields.assigneeId;
  if (
    assigneeId !== null &&
    assigneeId !== currentAssigneeId &&
    !canBeAssigned(sql, project.conversationId, assigneeId)
  ) {
    return { status: "assignee_not_member" };
  }

  const status = fields.status ?? task.status;
  let position = task.position;
  let renumberedIds: string[] = [];
  const moves = fields.beforeTaskId !== undefined || status !== task.status;
  if (moves && fields.beforeTaskId !== task.id) {
    const place = placeTask(sql, project.id, status, task.id, fields.beforeTaskId ?? null);
    if (place === null) {
      return { status: "place_not_found" };
    }
    ({ position, renumberedIds } = place);
  }

  const now = new Date(nowMs).toISOString();
  sql.exec(
    `UPDATE tasks
        SET title = ?, description = ?, status = ?, priority = ?, assignee_id = ?,
            due_date = ?, position = ?, updated_at = ?, completed_at = ?, version = version + 1
      WHERE id = ?`,
    fields.title ?? task.title,
    fields.description ?? task.description,
    status,
    fields.priority ?? task.priority,
    assigneeId,
    fields.dueDate === undefined ? task.dueDate : fields.dueDate,
    position,
    now,
    status === "done" ? (task.completedAt ?? now) : null,
    task.id,
  );
  touchProject(sql, project.id);
  return {
    status: "ok",
    task: readTask(sql, task.id),
    project: readProject(sql, project.id),
    renumbered: renumberedIds.map((id) => readTask(sql, id)),
  };
}

export type DeleteTaskResult =
  | { status: "ok"; taskId: string; project: Project }
  | AccessFailure
  | RateLimited
  | Archived;

export function deleteTask(
  sql: DomainSqlStorage,
  input: TaskRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteTaskResult {
  const { actingUserId, taskId } = input;
  const open = admitToContent(sql, TASKS, { actingUserId, id: taskId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { task, project } = open.item;
  sql.exec("DELETE FROM tasks WHERE id = ?", task.id);
  touchProject(sql, project.id);
  return { status: "ok", taskId: task.id, project: readProject(sql, project.id) };
}
