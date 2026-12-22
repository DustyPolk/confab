/** HTTP client for Channel Projects and Tasks. */
import type {
  CreateTaskInput,
  DeleteProjectResponse,
  DeleteTaskResponse,
  ProjectDetailResponse,
  ProjectListResponse,
  ProjectResponse,
  TaskResponse,
  UpdateTaskInput,
} from "../shared/projects";
import type { ChartSettings } from "../shared/project-charts";
import { requestJson } from "./api";

const projectsPath = (channelId: string): string =>
  `/api/channels/${encodeURIComponent(channelId)}/projects`;
const projectPath = (projectId: string): string =>
  `/api/projects/${encodeURIComponent(projectId)}`;
const taskPath = (taskId: string): string => `/api/tasks/${encodeURIComponent(taskId)}`;

export function fetchProjects(
  channelId: string,
  signal?: AbortSignal,
): Promise<ProjectListResponse> {
  return requestJson(projectsPath(channelId), { method: "GET", signal });
}

export function createProject(channelId: string, name: string): Promise<ProjectResponse> {
  return requestJson(projectsPath(channelId), { method: "POST", body: JSON.stringify({ name }) });
}

export function fetchProject(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectDetailResponse> {
  return requestJson(projectPath(projectId), { method: "GET", signal });
}

export function renameProject(projectId: string, name: string): Promise<ProjectResponse> {
  return requestJson(projectPath(projectId), { method: "PATCH", body: JSON.stringify({ name }) });
}

export function deleteProject(projectId: string): Promise<DeleteProjectResponse> {
  return requestJson(projectPath(projectId), { method: "DELETE" });
}

const chartPath = (projectId: string, chartId: string): string =>
  `${projectPath(projectId)}/charts/${encodeURIComponent(chartId)}`;

export function createChart(projectId: string, settings: ChartSettings): Promise<ProjectResponse> {
  return requestJson(`${projectPath(projectId)}/charts`, {
    method: "POST",
    body: JSON.stringify(settings),
  });
}

export function updateChart(
  projectId: string,
  chartId: string,
  settings: ChartSettings,
): Promise<ProjectResponse> {
  return requestJson(chartPath(projectId, chartId), {
    method: "PATCH",
    body: JSON.stringify(settings),
  });
}

export function deleteChart(projectId: string, chartId: string): Promise<ProjectResponse> {
  return requestJson(chartPath(projectId, chartId), { method: "DELETE" });
}

export function createTask(projectId: string, input: CreateTaskInput): Promise<TaskResponse> {
  return requestJson(`${projectPath(projectId)}/tasks`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateTask(taskId: string, input: UpdateTaskInput): Promise<TaskResponse> {
  return requestJson(taskPath(taskId), { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteTask(taskId: string): Promise<DeleteTaskResponse> {
  return requestJson(taskPath(taskId), { method: "DELETE" });
}
