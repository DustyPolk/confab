import { describe, expect, it } from "vitest";

import { deriveAvatar } from "../../src/shared/avatar";
import type { Project, Task } from "../../src/shared/projects";
import { channelProjectsPath, parseAppRoute } from "../../src/shared/routes";
import { parseRealtimeEventJson, type RealtimeEvent } from "../../src/shared/realtime";
import {
  applyOptimisticUpdate,
  applyProjectEvent,
  applyProjectListEvent,
  applyTaskChange,
  calendarDays,
  formatDueDate,
  isOverdue,
  isSamePlace,
  shiftMonth,
} from "../../src/web/project-state";

const person = {
  id: "usr_1",
  handle: "ana",
  displayName: "Ana",
  avatar: deriveAvatar("ana", "Ana", null),
};
const project: Project = {
  id: "prj_1",
  conversationId: "cnv_1",
  name: "Launch",
  createdBy: person,
  createdAt: "2026-12-01T00:00:00.000Z",
  taskCount: 3,
  doneTaskCount: 0,
  charts: [],
  version: 5,
};
function task(id: string, position: number, over: Partial<Task> = {}): Task {
  return {
    id,
    projectId: project.id,
    title: id,
    description: "",
    status: "todo",
    priority: "none",
    assignee: null,
    dueDate: null,
    position,
    createdBy: person,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    message: null,
    version: 2,
    ...over,
  };
}
const state = { project, tasks: [task("a", 1), task("b", 2), task("c", 3)] };
const ids = (tasks: readonly Task[]): string[] => tasks.map((entry) => entry.id);

describe("project state", () => {
  it("ignores a stale Task and a stale Project, and applies newer ones in order", () => {
    const stale = applyTaskChange(state, {
      taskId: "a",
      task: task("a", 9, { version: 1 }),
      project: { ...project, name: "Old", version: 4 },
    });
    expect(ids(stale.tasks)).toEqual(["a", "b", "c"]);
    expect(stale.project.name).toBe("Launch");
    const newer = applyTaskChange(state, {
      taskId: "a",
      task: task("a", 9, { version: 3 }),
      project: { ...project, version: 6 },
    });
    expect(ids(newer.tasks)).toEqual(["b", "c", "a"]);
    expect(newer.project.version).toBe(6);
  });

  it("folds deletions of a Task and of the Project, and ignores other Projects", () => {
    const payload = { conversationId: "cnv_1", projectId: "prj_1", project };
    const removed = applyProjectEvent(state, {
      type: "task.updated",
      payload: { ...payload, taskId: "b", task: null },
    });
    expect(ids(removed!.tasks)).toEqual(["a", "c"]);
    const deleted = { type: "project.updated", payload: { ...payload, project: null } } as const;
    expect(applyProjectEvent(state, deleted)).toBeNull();
    expect(applyProjectListEvent([project], "cnv_1", deleted)).toEqual([]);
    expect(applyProjectListEvent([project], "cnv_2", deleted)).toEqual([project]);
  });

  it("places an optimistic move where the server will put it", () => {
    const first = applyOptimisticUpdate(state, "c", { beforeTaskId: "a" }, []);
    expect(ids(first.tasks)).toEqual(["c", "a", "b"]);
    const between = applyOptimisticUpdate(state, "a", { beforeTaskId: "c" }, []);
    expect(ids(between.tasks)).toEqual(["b", "a", "c"]);
    const across = applyOptimisticUpdate(state, "a", { status: "done", assigneeId: "usr_1" }, [person]);
    expect(ids(across.tasks)).toEqual(["b", "c", "a"]);
    expect(across.tasks[2]!.assignee).toEqual(person);
  });

  it("recognizes a drop that changes nothing", () => {
    expect(isSamePlace(state.tasks, "a", "todo", "a")).toBe(true);
    expect(isSamePlace(state.tasks, "a", "todo", "b")).toBe(true);
    expect(isSamePlace(state.tasks, "c", "todo", null)).toBe(true);
    expect(isSamePlace(state.tasks, "a", "todo", "c")).toBe(false);
    expect(isSamePlace(state.tasks, "a", "done", null)).toBe(false);
  });

  it("reads due dates as calendar dates", () => {
    expect(isOverdue(task("a", 1, { dueDate: "2026-12-20" }), "2026-12-21")).toBe(true);
    expect(isOverdue(task("a", 1, { dueDate: "2026-12-21" }), "2026-12-21")).toBe(false);
    expect(isOverdue(task("a", 1, { dueDate: "2026-12-20", status: "done" }), "2026-12-21")).toBe(
      false,
    );
    expect(formatDueDate("2027-03-01")).toMatch(/2027/);
  });

  it("lays out calendar months", () => {
    const days = calendarDays("2026-12");
    expect(days).toHaveLength(42);
    expect(days[0]).toBe("2026-11-29");
    expect(days[2]).toBe("2026-12-01");
    expect(days.at(-1)).toBe("2027-01-09");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
  });

  it("marks the Message of a Task as deleted at once", () => {
    const message = {
      id: "msg_1",
      sequence: 4,
      rootMessageId: null,
      rootSequence: null,
      deleted: false,
    };
    const linked = { project, tasks: [task("a", 1, { message }), task("b", 2)] };
    const deleted = (id: string) =>
      ({ type: "message.deleted", payload: { message: { id } } }) as RealtimeEvent;
    const after = applyProjectEvent(linked, deleted("msg_1"))!;
    expect(after.tasks[0]!.message).toEqual({ ...message, deleted: true });
    expect(applyProjectEvent(linked, deleted("msg_2"))).toBe(linked);
  });

  it("parses realtime frames strictly", () => {
    const payload = {
      conversationId: "cnv_1",
      projectId: "prj_1",
      taskId: "a",
      task: task("a", 1),
      project,
    };
    const frame = (value: unknown): string =>
      JSON.stringify({ type: "task.updated", payload: value });
    expect(parseRealtimeEventJson(frame(payload))?.type).toBe("task.updated");
    expect(parseRealtimeEventJson(frame({ ...payload, extra: 1 }))).toBeNull();
    const reply = { id: "m", sequence: 2, rootMessageId: "r", rootSequence: 1, deleted: false };
    const from = (message: unknown) => frame({ ...payload, task: { ...payload.task, message } });
    expect(parseRealtimeEventJson(from(reply))?.type).toBe("task.updated");
    expect(parseRealtimeEventJson(from({ ...reply, rootSequence: null }))).toBeNull();
    expect(parseRealtimeEventJson(from({ ...reply, body: "text" }))).toBeNull();
    expect(parseRealtimeEventJson(frame({ ...payload, projectId: "prj_2" }))).toBeNull();
  });
});

describe("project routes", () => {
  it("round-trips the list, a Project, and its view", () => {
    expect(parseAppRoute(channelProjectsPath("general"))).toEqual({
      kind: "channel_projects",
      slug: "general",
      projectId: null,
      view: "table",
      taskId: null,
    });
    expect(channelProjectsPath("ops", "prj_1", "board")).toBe(
      "/channels/ops/projects/prj_1?view=board",
    );
    expect(parseAppRoute("/channels/ops/projects/prj_1", "?view=board")).toMatchObject({
      projectId: "prj_1",
      view: "board",
    });
    const openTask = channelProjectsPath("ops", "prj_1", "board", "tsk_1");
    expect(openTask).toBe("/channels/ops/projects/prj_1?view=board&task=tsk_1");
    expect(parseAppRoute(...(openTask.split(/(?=\?)/) as [string, string]))).toMatchObject({
      view: "board",
      taskId: "tsk_1",
    });
    expect(parseAppRoute("/channels/ops/other")).toEqual({ kind: "unknown" });
  });
});
