/** Loads a Channel's Projects, or one Project with its Tasks, and keeps them live. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { MessageAuthor } from "../shared/api";
import type { CreateTaskInput, Project, UpdateTaskInput } from "../shared/projects";
import type { RealtimeEvent } from "../shared/realtime";
import { ApiRequestError } from "./api";
import {
  applyOptimisticUpdate,
  applyProjectEvent,
  applyProjectListEvent,
  applyTaskChange,
  upsertProject,
  type ProjectState,
} from "./project-state";
import {
  createProject,
  createTask,
  deleteTask,
  fetchProject,
  fetchProjects,
  renameProject,
  updateTask,
} from "./projects-api";
import { useRealtime } from "./realtime";

/** Loading, loaded, or known not to exist (any more). */
type Loaded<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "gone" };

function ready<T>(value: T | null): Loaded<T> {
  return value === null ? { status: "gone" } : { status: "ready", value };
}

interface LiveResource<T> {
  value: T | null;
  error: string | null;
  /** The resource does not exist, or no longer does. */
  gone: boolean;
  /** Loads again, keeping what is on screen meanwhile. */
  retry: () => void;
  /** Applies a local change if something is loaded. */
  change: (update: (value: T) => T) => void;
}

/**
 * Loads a value and folds realtime events into it. Events that arrive while a
 * load is in flight are applied again on top of its result, so a snapshot read
 * just before a change cannot hide that change.
 */
function useLiveResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  applyEvent: (value: T, event: RealtimeEvent) => T | null,
  handlers: { onSignedOut: () => void; onAccessLost: () => Promise<void> },
): LiveResource<T> {
  const { subscribe, reconnectCount } = useRealtime();
  const [loaded, setLoaded] = useState<Loaded<T>>({ status: "loading" });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pendingEvents = useRef<RealtimeEvent[] | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(
    () =>
      subscribe((event) => {
        pendingEvents.current?.push(event);
        setLoaded((current) =>
          current.status === "ready" ? ready(applyEvent(current.value, event)) : current,
        );
      }),
    [subscribe, applyEvent],
  );

  // A different resource must not show the previous one while it loads.
  useEffect(() => setLoaded({ status: "loading" }), [load]);

  useEffect(() => {
    const controller = new AbortController();
    const events: RealtimeEvent[] = [];
    pendingEvents.current = events;
    setError(null);
    load(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        let next: T | null = result;
        for (const event of events) {
          next = next === null ? null : applyEvent(next, event);
        }
        setLoaded(ready(next));
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (caught instanceof ApiRequestError && caught.status === 401) {
          handlersRef.current.onSignedOut();
          return;
        }
        if (caught instanceof ApiRequestError && (caught.status === 403 || caught.status === 404)) {
          setLoaded({ status: "gone" });
          void handlersRef.current.onAccessLost();
          return;
        }
        setError(
          caught instanceof ApiRequestError ? caught.message : "Could not load. Please try again.",
        );
      })
      .finally(() => {
        if (pendingEvents.current === events) {
          pendingEvents.current = null;
        }
      });
    return () => controller.abort();
  }, [load, applyEvent, attempt, reconnectCount]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const change = useCallback((update: (value: T) => T) => {
    setLoaded((current) =>
      current.status === "ready" ? { status: "ready", value: update(current.value) } : current,
    );
  }, []);
  return {
    value: loaded.status === "ready" ? loaded.value : null,
    gone: loaded.status === "gone",
    error,
    retry,
    change,
  };
}

export interface ProjectScreenHandlers {
  onSignedOut: () => void;
  onAccessLost: () => Promise<void>;
}

export interface ProjectList {
  projects: readonly Project[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Project>;
}

export function useProjectList(channelId: string, handlers: ProjectScreenHandlers): ProjectList {
  const load = useCallback(
    async (signal: AbortSignal): Promise<readonly Project[]> =>
      (await fetchProjects(channelId, signal)).projects,
    [channelId],
  );
  const applyEvent = useCallback(
    (projects: readonly Project[], event: RealtimeEvent) =>
      applyProjectListEvent(projects, channelId, event),
    [channelId],
  );
  const { value, error, retry, change } = useLiveResource(load, applyEvent, handlers);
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
  addTask: (input: CreateTaskInput) => Promise<void>;
  /** Shows the change at once and restores the server's copy if it is refused. */
  editTask: (taskId: string, input: UpdateTaskInput) => Promise<void>;
  removeTask: (taskId: string) => Promise<void>;
}

export function useOpenProject(
  projectId: string,
  members: readonly MessageAuthor[],
  handlers: ProjectScreenHandlers,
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
      change((state) =>
        project.version >= state.project.version ? { ...state, project } : state,
      );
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
  return { state: value, error, gone, retry, rename, addTask, editTask, removeTask };
}
