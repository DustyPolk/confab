import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ApiErrorBody, AuthSessionResponse } from "../../src/shared/api";
import { MAX_CHARTS_PER_PROJECT } from "../../src/shared/project-charts";
import type {
  DeleteTaskResponse,
  Project,
  ProjectDetailResponse,
  ProjectListResponse,
  ProjectResponse,
  Task,
  TaskResponse,
} from "../../src/shared/projects";
import {
  completeFirstRunSetup,
  connectRealtime,
  createChannel,
  joinViaInvite,
  realtimeEventsOfType,
  sendDirectMessage,
  startApp,
  waitForRealtimeEvent,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";

const ADMIN_INPUT = {
  workspaceName: "Projects Workspace",
  email: "admin-prj@example.test",
  handle: "admin-prj",
  displayName: "Admin Prj",
  password: "correct-horse-battery",
} as const;

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

async function member(app: RunningApp, admin: HttpClient, name: string) {
  const joined = await joinViaInvite(app, admin, {
    email: `${name}@example.test`,
    handle: name,
    displayName: name,
  });
  return { client: joined.client, id: joined.response.json<AuthSessionResponse>().user.id };
}

async function addChannelMember(client: HttpClient, channelId: string, userId: string) {
  const response = await client.post(`/api/channels/${channelId}/members`, { json: { userId } });
  expect(response.status).toBe(200);
}

async function newProject(client: HttpClient, channelId: string, name: string): Promise<Project> {
  const response = await client.post(`/api/channels/${channelId}/projects`, { json: { name } });
  expect(response.status).toBe(201);
  return response.json<ProjectResponse>().project;
}

async function newTask(
  client: HttpClient,
  projectId: string,
  json: Record<string, unknown>,
): Promise<Task> {
  const response = await client.post(`/api/projects/${projectId}/tasks`, { json });
  expect(response.status).toBe(201);
  return response.json<TaskResponse>().task;
}

async function titles(client: HttpClient, projectId: string, status: string): Promise<string[]> {
  const detail = (await client.get(`/api/projects/${projectId}`)).json<ProjectDetailResponse>();
  return detail.tasks.filter((task) => task.status === status).map((task) => task.title);
}

function code(response: { json<T>(): T }): string {
  return response.json<ApiErrorBody>().error.code;
}

describe("Channel Projects and Tasks", () => {
  it("creates, edits, orders, counts, and deletes with live events for Channel members", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const alice = await member(app, admin, "alice");
      const bob = await member(app, admin, "bob");
      const socket = await connectRealtime(app, bob.client);
      try {
        const project = await newProject(alice.client, generalId, "  Website   relaunch ");
        expect(project).toMatchObject({ name: "Website relaunch", taskCount: 0, version: 1 });
        expect(project.createdBy.id).toBe(alice.id);
        await waitForRealtimeEvent(
          socket,
          "project.updated",
          (event) => event.payload.project?.name === "Website relaunch",
        );

        const a = await newTask(alice.client, project.id, { title: "A" });
        const b = await newTask(alice.client, project.id, {
          title: "B",
          description: "Second",
          assigneeId: bob.id,
          dueDate: "2027-02-28",
          priority: "high",
        });
        const c = await newTask(bob.client, project.id, { title: "C" });
        expect(a).toMatchObject({ status: "todo", priority: "none", assignee: null, dueDate: null });
        expect(b).toMatchObject({ description: "Second", dueDate: "2027-02-28", priority: "high" });
        expect(b.assignee?.id).toBe(bob.id);
        expect(await titles(bob.client, project.id, "todo")).toEqual(["A", "B", "C"]);

        // Reorder inside a column, then move across to an exact place.
        expect(
          (await bob.client.patch(`/api/tasks/${c.id}`, { json: { beforeTaskId: a.id } })).status,
        ).toBe(200);
        expect(await titles(bob.client, project.id, "todo")).toEqual(["C", "A", "B"]);
        await bob.client.patch(`/api/tasks/${b.id}`, { json: { status: "done" } });
        const moved = await bob.client.patch(`/api/tasks/${a.id}`, {
          json: { status: "done", beforeTaskId: b.id },
        });
        const movedBody = moved.json<TaskResponse>();
        expect(movedBody.task.completedAt).not.toBeNull();
        expect(movedBody.project).toMatchObject({ taskCount: 3, doneTaskCount: 2 });
        expect(await titles(bob.client, project.id, "done")).toEqual(["A", "B"]);
        const event = await waitForRealtimeEvent(
          socket,
          "task.updated",
          (candidate) =>
            candidate.payload.taskId === a.id && candidate.payload.task?.status === "done",
        );
        expect(event.payload.project.doneTaskCount).toBe(2);

        // A partial update leaves the other fields alone, and reopening clears completion.
        const reopened = (
          await alice.client.patch(`/api/tasks/${b.id}`, { json: { status: "blocked" } })
        ).json<TaskResponse>().task;
        expect(reopened).toMatchObject({
          title: "B",
          description: "Second",
          dueDate: "2027-02-28",
          completedAt: null,
        });
        expect(reopened.assignee?.id).toBe(bob.id);

        // Tasks come in board order: to do, in progress, blocked, done.
        const ordered = (await bob.client.get(`/api/projects/${project.id}`))
          .json<ProjectDetailResponse>()
          .tasks.map((task) => task.status);
        expect(ordered).toEqual(["todo", "blocked", "done"]);

        // A place in another column no longer holds that Task.
        const stale = await alice.client.patch(`/api/tasks/${c.id}`, {
          json: { beforeTaskId: b.id },
        });
        expect([stale.status, code(stale)]).toEqual([409, "task_place_changed"]);

        const removed = await bob.client.delete(`/api/tasks/${c.id}`);
        expect(removed.json<DeleteTaskResponse>().project.taskCount).toBe(2);
        await waitForRealtimeEvent(
          socket,
          "task.updated",
          (candidate) => candidate.payload.taskId === c.id && candidate.payload.task === null,
        );

        // Bob did not create the Project; an Admin may delete it in a public Channel.
        const refused = await bob.client.delete(`/api/projects/${project.id}`);
        expect([refused.status, code(refused)]).toEqual([403, "project_delete_forbidden"]);
        expect((await admin.delete(`/api/projects/${project.id}`)).status).toBe(200);
        await waitForRealtimeEvent(
          socket,
          "project.updated",
          (candidate) => candidate.payload.project === null,
        );
        expect((await bob.client.get(`/api/projects/${project.id}`)).status).toBe(404);
        expect((await bob.client.get(`/api/tasks/${a.id}`)).status).toBe(405);
        expect((await bob.client.patch(`/api/tasks/${a.id}`, { json: { title: "x" } })).status).toBe(
          404,
        );
      } finally {
        socket.close();
      }
    });
  });

  it("starts with three charts that every Channel member can change live", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
      const alice = await member(app, admin, "alice");
      const bob = await member(app, admin, "bob");
      const socket = await connectRealtime(app, alice.client);
      try {
        const project = await newProject(admin, generalId, "Charts");
        const charts = `/api/projects/${project.id}/charts`;
        expect(project.charts.map((chart) => chart.type)).toEqual(["donut", "bar", "line"]);

        const settings = { type: "column", groupBy: "due", splitBy: "priority" };
        const added = await bob.client.post(charts, { json: settings });
        expect(added.status).toBe(201);
        const chart = added.json<ProjectResponse>().project.charts.at(-1)!;
        expect(chart).toMatchObject(settings);
        await waitForRealtimeEvent(
          socket,
          "project.updated",
          (event) => event.payload.project?.charts.length === 4,
        );

        const next = { type: "donut", groupBy: "priority", splitBy: null };
        const changed = await alice.client.patch(`${charts}/${chart.id}`, { json: next });
        expect(changed.json<ProjectResponse>().project.charts.at(-1)).toEqual({
          id: chart.id,
          ...next,
        });
        const removed = await bob.client.delete(`${charts}/status`);
        expect(removed.json<ProjectResponse>().project.charts.map(({ id }) => id)).toEqual([
          "assignee",
          "progress",
          chart.id,
        ]);
        const again = await alice.client.patch(`${charts}/status`, { json: next });
        expect([again.status, code(again)]).toEqual([404, "chart_not_found"]);
        const invalid = await bob.client.post(charts, { json: { ...next, splitBy: "status" } });
        expect([invalid.status, code(invalid)]).toEqual([422, "validation_failed"]);

        for (let count = 3; count < MAX_CHARTS_PER_PROJECT; count += 1) {
          expect((await bob.client.post(charts, { json: next })).status).toBe(201);
        }
        const over = await bob.client.post(charts, { json: next });
        expect([over.status, code(over)]).toEqual([422, "chart_limit_reached"]);
      } finally {
        socket.close();
      }

      // A private Channel's Project hides its charts from an Admin outside it.
      const secret = await createChannel(alice.client, { slug: "secret", visibility: "private" });
      const hidden = await newProject(alice.client, secret.channel.id, "Hidden");
      const line = { json: { type: "line", groupBy: null, splitBy: null } };
      const path = `/api/projects/${hidden.id}/charts`;
      for (const response of [
        await admin.post(path, line),
        await admin.patch(`${path}/status`, line),
        await admin.delete(`${path}/status`),
      ]) {
        expect([response.status, code(response)]).toEqual([404, "project_not_found"]);
      }
    });
  });

  it("keeps a column in order when one gap is split until it must be renumbered", async () => {
    await withApp(
      async (app) => {
        const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
        const admin = setup.client;
        const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
        const socket = await connectRealtime(app, admin);
        try {
          const project = await newProject(admin, generalId, "Order");
          const [x, y] = [
            await newTask(admin, project.id, { title: "x" }),
            await newTask(admin, project.id, { title: "y" }),
          ];
          const last = await newTask(admin, project.id, { title: "last" });
          // Alternating x and y directly before "last" halves the gap each time.
          for (let i = 0; i < 80; i += 1) {
            const mover = i % 2 === 0 ? x : y;
            const response = await admin.patch(`/api/tasks/${mover.id}`, {
              json: { beforeTaskId: last.id },
            });
            expect(response.status).toBe(200);
            if (i % 10 === 9) {
              expect(await titles(admin, project.id, "todo")).toEqual(["x", "y", "last"]);
            }
          }
          // "last" was never moved, so an event for it proves the renumbering was published.
          expect(
            realtimeEventsOfType(socket, "task.updated").filter(
              (event) => event.payload.taskId === last.id,
            ).length,
          ).toBeGreaterThan(1);
        } finally {
          socket.close();
        }
      },
      { env: { PROJECT_WRITE_RATE_LIMIT_MAX: "500" } },
    );
  });

  it("limits every route and event to Channel members, Admins included, and offers none in DMs", async () => {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
      const admin = setup.client;
      const alice = await member(app, admin, "alice");
      const bob = await member(app, admin, "bob");
      const secret = (await createChannel(alice.client, { slug: "secret", visibility: "private" }))
        .channel.id;
      const open = (await createChannel(alice.client, { slug: "open", visibility: "public" }))
        .channel.id;
      const adminSocket = await connectRealtime(app, admin);
      try {
        const project = await newProject(alice.client, secret, "Hidden zebraquokka");
        const task = await newTask(alice.client, project.id, { title: "Hidden task" });

        const requests: Array<[string, (id: string, taskId: string) => Promise<{ status: number; bodyText: string }>]> = [
          ["get", (id) => admin.get(`/api/projects/${id}`)],
          ["rename", (id) => admin.patch(`/api/projects/${id}`, { json: { name: "x" } })],
          ["delete", (id) => admin.delete(`/api/projects/${id}`)],
          ["add task", (id) => admin.post(`/api/projects/${id}/tasks`, { json: { title: "x" } })],
          ["edit task", (_, id) => admin.patch(`/api/tasks/${id}`, { json: { title: "x" } })],
          ["delete task", (_, id) => admin.delete(`/api/tasks/${id}`)],
        ];
        for (const [name, run] of requests) {
          const real = await run(project.id, task.id);
          const fake = await run("prj_missing", "tsk_missing");
          expect([name, real.status]).toEqual([name, 404]);
          expect(real.bodyText).toBe(fake.bodyText);
        }
        expect((await admin.get(`/api/channels/${secret}/projects`)).status).toBe(404);
        expect(
          (await admin.post(`/api/channels/${secret}/projects`, { json: { name: "x" } })).status,
        ).toBe(404);

        // Public but not joined: visible as a Channel, closed until joining.
        const openProject = await newProject(alice.client, open, "Open");
        const unjoined = await bob.client.get(`/api/projects/${openProject.id}`);
        expect([unjoined.status, code(unjoined)]).toEqual([403, "channel_member_required"]);

        // Only Channel members can be assigned; one who leaves stays on the Task.
        const outsider = await alice.client.patch(`/api/tasks/${task.id}`, {
          json: { assigneeId: bob.id },
        });
        expect(outsider.status).toBe(422);
        await addChannelMember(alice.client, secret, bob.id);
        expect(
          (await alice.client.patch(`/api/tasks/${task.id}`, { json: { assigneeId: bob.id } }))
            .status,
        ).toBe(200);
        expect((await bob.client.post(`/api/channels/${secret}/leave`)).status).toBe(200);
        expect((await bob.client.get(`/api/projects/${project.id}`)).status).toBe(404);
        const kept = await alice.client.patch(`/api/tasks/${task.id}`, { json: { title: "Kept" } });
        expect(kept.json<TaskResponse>().task.assignee?.id).toBe(bob.id);

        // Once its creator has left, any remaining member can delete a Project.
        await addChannelMember(alice.client, secret, bob.id);
        expect((await bob.client.delete(`/api/projects/${project.id}`)).status).toBe(403);
        expect((await alice.client.post(`/api/channels/${secret}/leave`)).status).toBe(200);
        expect((await bob.client.delete(`/api/projects/${project.id}`)).status).toBe(200);

        const dm = await sendDirectMessage(alice.client, bob.id, { body: "hi" });
        expect((await alice.client.get(`/api/channels/${dm.conversation.id}/projects`)).status).toBe(
          404,
        );

        // Flush the Admin's socket with an event it may see, then look for leaks.
        const general = setup.response.json<AuthSessionResponse>().generalChannel.id;
        await newProject(admin, general, "Flush marker");
        await waitForRealtimeEvent(
          adminSocket,
          "project.updated",
          (event) => event.payload.project?.name === "Flush marker",
        );
        expect(realtimeEventsOfType(adminSocket, "project.updated")).toHaveLength(1);
        expect(realtimeEventsOfType(adminSocket, "task.updated")).toHaveLength(0);
      } finally {
        adminSocket.close();
      }
    });
  });

  it("validates input, throttles writes, and keeps Projects across a restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-projects-"));
    try {
      let generalId = "";
      await withApp(
        async (app) => {
          const setup = await completeFirstRunSetup(app, ADMIN_INPUT);
          const admin = setup.client;
          generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
          const project = await newProject(admin, generalId, "Kept");
          await newTask(admin, project.id, { title: "é".repeat(200), description: "\u0001".repeat(2000) });

          for (const json of [
            { title: " " },
            { title: "a".repeat(201) },
            { title: "ok", status: "nope" },
            { title: "ok", dueDate: "2027-02-30" },
            { title: "ok", secret: "SECRET" },
          ]) {
            const response = await admin.post(`/api/projects/${project.id}/tasks`, { json });
            expect([response.status, code(response)]).toEqual([422, "validation_failed"]);
            expect(response.bodyText).not.toContain("SECRET");
          }

          await newTask(admin, project.id, { title: "third write" });
          const limited = await admin.post(`/api/projects/${project.id}/tasks`, {
            json: { title: "fourth write" },
          });
          expect(limited.status).toBe(429);
          expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        },
        { dataDir, env: { PROJECT_WRITE_RATE_LIMIT_MAX: "3" } },
      );
      await withApp(
        async (app) => {
          const client = app.client();
          await client.post("/api/auth/login", {
            json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
          });
          const list = (
            await client.get(`/api/channels/${generalId}/projects`)
          ).json<ProjectListResponse>();
          expect(list.projects).toMatchObject([{ name: "Kept", taskCount: 2 }]);
        },
        { dataDir },
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
