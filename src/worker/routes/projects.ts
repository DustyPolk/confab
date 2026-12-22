/**
 * Channel Project, Task, and Chart routes.
 */
import {
  MAX_PROJECTS_PER_CHANNEL,
  MAX_TASKS_PER_PROJECT,
  TASK_DESCRIPTION_MAX_LENGTH,
  validateCreateTaskInput,
  validateProjectInput,
  validateUpdateTaskInput,
  type DeleteProjectResponse,
  type DeleteTaskResponse,
  type ProjectDetailResponse,
  type ProjectListResponse,
  type ProjectResponse,
  type TaskResponse,
} from "../../shared/projects";
import { MAX_CHARTS_PER_PROJECT, readChartSettings } from "../../shared/project-charts";
import type { ChangeChartResult, TaskWriteResult } from "../domain/projects";
import {
  MAX_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  channelMemberRequiredResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";

/** A full-length description in escaped JSON (up to 12 bytes a character) plus the other fields. */
const MAX_TASK_BODY_BYTES = Math.max(MAX_JSON_BODY_BYTES, TASK_DESCRIPTION_MAX_LENGTH * 12 + 8_192);

type ProjectParams = ApiAuthContext<{ readonly projectId: string }>;
type ChartParams = ApiAuthContext<{ readonly projectId: string; readonly chartId: string }>;
type TaskParams = ApiAuthContext<{ readonly taskId: string }>;
type ChannelParams = ApiAuthContext<{ readonly channelId: string }>;

/**
 * Access failures for a Project or Task ID. One in a private Channel the
 * caller cannot see answers exactly like one that does not exist.
 */
function accessErrorResponse(
  status: "forbidden" | "not_found" | "member_required",
  noun: "project" | "task",
): Response {
  switch (status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "not_found":
      return noun === "project"
        ? errorResponse(404, "project_not_found", "Project not found.")
        : errorResponse(404, "task_not_found", "Task not found.");
  }
}

function throttledResponse(retryAfterSeconds: number): Response {
  return rateLimitedResponse(retryAfterSeconds, "Too many Project changes. Try again shortly.");
}

function taskWriteResponse(
  result: TaskWriteResult,
  noun: "project" | "task",
  okStatus: number,
): Response {
  switch (result.status) {
    case "ok": {
      const body: TaskResponse = { task: result.task, project: result.project };
      return jsonResponse(body, { status: okStatus });
    }
    case "limit_reached":
      return errorResponse(
        422,
        "task_limit_reached",
        `A Project can have at most ${MAX_TASKS_PER_PROJECT} Tasks.`,
      );
    case "assignee_not_member":
      return validationErrorResponse({
        assigneeId: "Only a member of this Channel can be assigned.",
      });
    case "place_not_found":
      return errorResponse(
        409,
        "task_place_changed",
        "The board changed while you were moving that Task. Try again.",
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status, noun);
  }
}

/** GET /api/channels/:channelId/projects */
export async function handleProjectsList({
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const result = await workspace.listProjects({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
  });
  if (result.status !== "ok") {
    return conversationAccessErrorResponse(result.status);
  }
  const body: ProjectListResponse = { projects: result.projects };
  return jsonResponse(body);
}

/** POST /api/channels/:channelId/projects */
export async function handleProjectCreate({
  request,
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateProjectInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.createProject({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
    projectId: generateId("prj"),
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: ProjectResponse = { project: result.project };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "limit_reached":
      return errorResponse(
        422,
        "project_limit_reached",
        `A Channel can have at most ${MAX_PROJECTS_PER_CHANNEL} Projects.`,
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return conversationAccessErrorResponse(result.status);
  }
}

/** GET /api/projects/:projectId */
export async function handleProjectGet({
  auth,
  workspace,
  params,
}: ProjectParams): Promise<Response> {
  const result = await workspace.getProject({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
  });
  if (result.status !== "ok") {
    return accessErrorResponse(result.status, "project");
  }
  const body: ProjectDetailResponse = { project: result.project, tasks: result.tasks };
  return jsonResponse(body);
}

/** PATCH /api/projects/:projectId */
export async function handleProjectRename({
  request,
  auth,
  workspace,
  params,
}: ProjectParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateProjectInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.renameProject({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: ProjectResponse = { project: result.project };
      return jsonResponse(responseBody);
    }
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status, "project");
  }
}

/** DELETE /api/projects/:projectId */
export async function handleProjectDelete({
  auth,
  workspace,
  params,
}: ProjectParams): Promise<Response> {
  const result = await workspace.deleteProject({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
  });
  switch (result.status) {
    case "ok": {
      const body: DeleteProjectResponse = { projectId: result.projectId };
      return jsonResponse(body);
    }
    case "not_allowed":
      return errorResponse(
        403,
        "project_delete_forbidden",
        "Only the Member who created this Project, or an Admin in a public Channel, can delete it.",
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status, "project");
  }
}

function chartWriteResponse(result: ChangeChartResult, okStatus: number): Response {
  switch (result.status) {
    case "ok": {
      const body: ProjectResponse = { project: result.project };
      return jsonResponse(body, { status: okStatus });
    }
    case "limit_reached":
      return errorResponse(
        422,
        "chart_limit_reached",
        `A Project can have at most ${MAX_CHARTS_PER_PROJECT} charts.`,
      );
    case "chart_not_found":
      return errorResponse(404, "chart_not_found", "That chart was deleted.");
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status, "project");
  }
}

function invalidChartResponse(): Response {
  return validationErrorResponse({ chart: "Choose settings that fit the chart type." });
}

/** POST /api/projects/:projectId/charts */
export async function handleChartCreate({
  request,
  auth,
  workspace,
  params,
}: ProjectParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const settings = readChartSettings(body.value);
  if (settings === null) {
    return invalidChartResponse();
  }
  const result = await workspace.changeChart({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
    change: { kind: "add", chartId: generateId("cht"), settings },
  });
  return chartWriteResponse(result, 201);
}

/** PATCH /api/projects/:projectId/charts/:chartId */
export async function handleChartUpdate({
  request,
  auth,
  workspace,
  params,
}: ChartParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const settings = readChartSettings(body.value);
  if (settings === null) {
    return invalidChartResponse();
  }
  const result = await workspace.changeChart({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
    change: { kind: "update", chartId: params.chartId, settings },
  });
  return chartWriteResponse(result, 200);
}

/** DELETE /api/projects/:projectId/charts/:chartId */
export async function handleChartDelete({
  auth,
  workspace,
  params,
}: ChartParams): Promise<Response> {
  const result = await workspace.changeChart({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
    change: { kind: "remove", chartId: params.chartId },
  });
  return chartWriteResponse(result, 200);
}

/** POST /api/projects/:projectId/tasks */
export async function handleTaskCreate({
  request,
  auth,
  workspace,
  params,
}: ProjectParams): Promise<Response> {
  const body = await readJsonObject(request, MAX_TASK_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateCreateTaskInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.createTask({
    actingUserId: auth.identity.user.id,
    projectId: params.projectId,
    taskId: generateId("tsk"),
    fields: validation.values,
  });
  return taskWriteResponse(result, "project", 201);
}

/** PATCH /api/tasks/:taskId */
export async function handleTaskUpdate({
  request,
  auth,
  workspace,
  params,
}: TaskParams): Promise<Response> {
  const body = await readJsonObject(request, MAX_TASK_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateUpdateTaskInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.updateTask({
    actingUserId: auth.identity.user.id,
    taskId: params.taskId,
    fields: validation.values,
  });
  return taskWriteResponse(result, "task", 200);
}

/** DELETE /api/tasks/:taskId */
export async function handleTaskDelete({
  auth,
  workspace,
  params,
}: TaskParams): Promise<Response> {
  const result = await workspace.deleteTask({
    actingUserId: auth.identity.user.id,
    taskId: params.taskId,
  });
  switch (result.status) {
    case "ok": {
      const body: DeleteTaskResponse = { taskId: result.taskId, project: result.project };
      return jsonResponse(body);
    }
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status, "task");
  }
}
