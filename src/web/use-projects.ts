/** Loads a Channel's Projects, or one Project with its Tasks, and keeps them live. */
import { useCallback, useMemo, useRef } from "react";

import type { MessageAuthor } from "../shared/api";
import type { CreateTaskInput, Project, UpdateTaskInput } from "../shared/projects";
import type { ChartSettings } from "../shared/project-charts";
import type { RealtimeEvent } from "../shared/realtime";
import {
  applyChartSettings,
  applyOptimisticUpdate,
  applyProjectChange,
  applyProjectEvent,
  applyProjectListEvent,
  applyTaskChange,
  upsertProject,
  type ProjectState,
} from "./project-state";
import {
  createChart,
  createProject,
  createTask,
  deleteChart,
  deleteTask,
  fetchProject,
  fetchProjects,
  renameProject,
  updateChart,
  updateTask,
} from "./projects-api";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import {
  useLiveResource,
  useLiveResourceStore,
  useLiveResourceValue,
  useRetryAfterFailure,
} from "./use-live-resource";

export interface ProjectList {
  projects: readonly Project[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Project>;
}

/** A Channel's Projects, kept live by the Channel's page. Empty while `channelId` is null. */
export function useProjectListStore(
  channelId: string | null,
  handlers: AccessEndHandlers,
): LiveResourceStore<readonly Project[]> {
  const load = useMemo(
    () =>
      channelId === null
        ? null
        : async (signal: AbortSignal): Promise<readonly Project[]> =>
            (await fetchProjects(channelId, signal)).projects,
    [channelId],
  );
  const applyEvent = useCallback(
    (projects: readonly Project[], event: RealtimeEvent) =>
      channelId === null ? projects : applyProjectListEvent(projects, channelId, event),
    [channelId],
  );
  return useLiveResourceStore(load, applyEvent, handlers);
}

export function useProjectList(
  channelId: string,
  store: LiveResourceStore<readonly Project[]>,
): ProjectList {
  const { value, error, retry, change } = useLiveResourceValue(store);
  useRetryAfterFailure(store);
  const create = useCallback(
    async (name: string): Promise<Project> => {
      const { project } = await createProject(channelId, name);
      change((projects) => upsertProject(projects, project));
      return project;
    },
    [channelId, change],
  );
  return { projects: value, error, retry, create };
}

export interface OpenProject {
  state: ProjectState | null;
  error: string | null;
  gone: boolean;
  retry: () => void;
  rename: (name: string) => Promise<void>;
  /** Resolves to the new Chart's ID. */
  addChart: (settings: ChartSettings) => Promise<string | null>;
  /** Shows the change at once and restores the server's copy if it is refused. */
  editChart: (chartId: string, settings: ChartSettings) => Promise<void>;
  removeChart: (chartId: string) => Promise<void>;
  addTask: (input: CreateTaskInput) => Promise<void>;
  /** Shows the change at once and restores the server's copy if it is refused. */
  editTask: (taskId: string, input: UpdateTaskInput) => Promise<void>;
  removeTask: (taskId: string) => Promise<void>;
}

export function useOpenProject(
  projectId: string,
  members: readonly MessageAuthor[],
  handlers: AccessEndHandlers,
): OpenProject {
  const load = useCallback(
    (signal: AbortSignal): Promise<ProjectState> => fetchProject(projectId, signal),
    [projectId],
  );
  const { value, error, gone, retry, change } = useLiveResource(
    load,
    applyProjectEvent,
    handlers,
  );
  const membersRef = useRef(members);
  membersRef.current = members;

  const rename = useCallback(
    async (name: string): Promise<void> => {
      const { project } = await renameProject(projectId, name);
      change((state) => applyProjectChange(state, project));
    },
    [projectId, change],
  );
  const addChart = useCallback(
    async (settings: ChartSettings): Promise<string | null> => {
      const { project } = await createChart(projectId, settings);
      change((state) => applyProjectChange(state, project));
      return project.charts.at(-1)?.id ?? null;
    },
    [projectId, change],
  );
  const editChart = useCallback(
    async (chartId: string, settings: ChartSettings): Promise<void> => {
      change((state) => applyChartSettings(state, chartId, settings));
      try {
        const { project } = await updateChart(projectId, chartId, settings);
        change((state) => applyProjectChange(state, project));
      } catch (caught) {
        retry();
        throw caught;
      }
    },
    [projectId, change, retry],
  );
  const removeChart = useCallback(
    async (chartId: string): Promise<void> => {
      const { project } = await deleteChart(projectId, chartId);
      change((state) => applyProjectChange(state, project));
    },
    [projectId, change],
  );
  const addTask = useCallback(
    async (input: CreateTaskInput): Promise<void> => {
      const { task, project } = await createTask(projectId, input);
      change((state) => applyTaskChange(state, { taskId: task.id, task, project }));
    },
    [projectId, change],
  );
  const editTask = useCallback(
    async (taskId: string, input: UpdateTaskInput): Promise<void> => {
      change((state) => applyOptimisticUpdate(state, taskId, input, membersRef.current));
      try {
        const { task, project } = await updateTask(taskId, input);
        // A Task deleted meanwhile must not come back with this answer.
        change((state) =>
          state.tasks.some((entry) => entry.id === taskId)
            ? applyTaskChange(state, { taskId, task, project })
            : state,
        );
      } catch (caught) {
        retry();
        throw caught;
      }
    },
    [change, retry],
  );
  const removeTask = useCallback(
    async (taskId: string): Promise<void> => {
      const { project } = await deleteTask(taskId);
      change((state) => applyTaskChange(state, { taskId, task: null, project }));
    },
    [change],
  );
  return {
    state: value,
    error,
    gone,
    retry,
    rename,
    addChart,
    editChart,
    removeChart,
    addTask,
    editTask,
    removeTask,
  };
}
