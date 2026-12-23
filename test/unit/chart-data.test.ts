import { describe, expect, it } from "vitest";

import { deriveAvatar } from "../../src/shared/avatar";
import {
  changeChartSettings,
  readChartSettings,
  type ChartGroup,
  type ChartSplit,
} from "../../src/shared/project-charts";
import type { Task } from "../../src/shared/projects";
import {
  MAX_ASSIGNEE_GROUPS,
  axisTicks,
  chartBars,
  chartTitle,
  percentOf,
  progressPoints,
} from "../../src/web/chart-data";

/** A Tuesday. */
const TODAY = "2026-12-22";
/** Midday, so the local date is the same in nearly every time zone. */
const noon = (date: string): string => `${date}T12:00:00.000Z`;

function person(name: string) {
  return { id: `usr_${name}`, handle: name, displayName: name, avatar: deriveAvatar(name, name, null) };
}
let nextId = 0;
function task(over: Partial<Task> = {}): Task {
  nextId += 1;
  const createdAt = noon("2026-12-20");
  return {
    id: `tsk_${nextId}`,
    projectId: "prj_1",
    title: "Task",
    description: "",
    status: "todo",
    priority: "none",
    assignee: null,
    dueDate: null,
    position: nextId,
    createdBy: person("ana"),
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    message: null,
    version: 1,
    ...over,
  };
}
const nameOf = (who: { displayName: string }): string => who.displayName;
const counts = (tasks: Task[], groupBy: ChartGroup, splitBy: ChartSplit | null) =>
  chartBars(tasks, groupBy, splitBy, nameOf, TODAY);

describe("chart settings", () => {
  it("accepts only settings that fit the type", () => {
    const valid = { type: "bar", groupBy: "assignee", splitBy: "status" };
    expect(readChartSettings(valid)).toEqual(valid);
    expect(readChartSettings({ type: "line", groupBy: null, splitBy: null })).not.toBeNull();
    for (const wrong of [
      { ...valid, type: "pie" },
      { ...valid, groupBy: null },
      { ...valid, splitBy: "assignee" },
      { ...valid, groupBy: "status" },
      { ...valid, extra: 1 },
      { type: "bar", groupBy: "assignee" },
      { type: "donut", groupBy: "assignee", splitBy: null },
      { type: "donut", groupBy: "status", splitBy: "priority" },
      { type: "line", groupBy: "status", splitBy: null },
    ]) {
      expect(readChartSettings(wrong)).toBeNull();
    }
  });

  it("drops the choices that a change makes impossible", () => {
    const bar = { type: "bar", groupBy: "assignee", splitBy: "status" } as const;
    expect(changeChartSettings(bar, { type: "column" })).toEqual({ ...bar, type: "column" });
    expect(changeChartSettings(bar, { groupBy: "status" }).splitBy).toBeNull();
    expect(changeChartSettings(bar, { type: "donut" })).toEqual({
      type: "donut",
      groupBy: "status",
      splitBy: null,
    });
    const line = changeChartSettings(bar, { type: "line" });
    expect(line).toEqual({ type: "line", groupBy: null, splitBy: null });
    expect(changeChartSettings(line, { type: "bar" }).groupBy).toBe("status");
  });

  it("names a chart after what it shows", () => {
    expect(chartTitle({ type: "bar", groupBy: "assignee", splitBy: "status" })).toBe(
      "Tasks by assignee and status",
    );
    expect(chartTitle({ type: "column", groupBy: "due", splitBy: null })).toBe(
      "Open tasks by due date",
    );
    expect(chartTitle({ type: "line", groupBy: null, splitBy: null })).toBe("Progress over time");
  });
});

describe("chart figures", () => {
  it("counts every status, empty ones too, and splits without empty parts", () => {
    const tasks = [
      task({ priority: "high" }),
      task(),
      task({ status: "done", completedAt: noon("2026-12-21"), priority: "high" }),
    ];
    const { bars, splits, total } = counts(tasks, "status", "priority");
    expect(total).toBe(3);
    expect(bars.map((bar) => [bar.label, bar.count])).toEqual([
      ["To do", 2],
      ["In progress", 0],
      ["Blocked", 0],
      ["Done", 1],
    ]);
    expect(bars[0]!.parts.map((part) => [part.label, part.count])).toEqual([
      ["High", 1],
      ["No priority", 1],
    ]);
    expect(splits.map((split) => split.label)).toEqual(["High", "No priority"]);
  });

  it("ranks people, adds up the ones past the limit, and puts nobody last", () => {
    const people = Array.from({ length: MAX_ASSIGNEE_GROUPS + 2 }, (_, index) =>
      person(`p${String(index).padStart(2, "0")}`),
    );
    const tasks = [
      ...people.map((assignee) => task({ assignee })),
      task({ assignee: people[5]! }),
      task(),
      task(),
      task(),
    ];
    const { bars } = counts(tasks, "assignee", null);
    expect(bars[0]).toMatchObject({ label: "p05", count: 2 });
    expect(bars).toHaveLength(MAX_ASSIGNEE_GROUPS + 2);
    expect(bars.at(-2)).toMatchObject({ label: "2 others", count: 2 });
    expect(bars.at(-1)).toMatchObject({ label: "Unassigned", count: 3 });
    // A single person over the limit is still named.
    const oneOver = counts(people.slice(1).map((assignee) => task({ assignee })), "assignee", null);
    expect(oneOver.bars).toHaveLength(MAX_ASSIGNEE_GROUPS + 1);
    expect(oneOver.bars.at(-1)!.label).toBe("p11");
  });

  it("sorts open tasks by when they are due, with weeks ending on Saturday", () => {
    const due = (dueDate: string | null, over: Partial<Task> = {}) => task({ dueDate, ...over });
    const { bars, total } = counts(
      [
        due("2026-12-21"),
        due("2026-12-01", { status: "done", completedAt: noon("2026-12-02") }),
        due("2026-12-22"),
        due("2026-12-26"),
        due("2026-12-27"),
        due("2027-01-02"),
        due("2027-01-03"),
        due(null),
      ],
      "due",
      null,
    );
    expect(total).toBe(7);
    expect(Object.fromEntries(bars.map((bar) => [bar.label, bar.count]))).toEqual({
      Overdue: 1,
      "This week": 2,
      "Next week": 2,
      Later: 1,
      "No date": 1,
    });
  });

  it("draws progress from zero to today's totals", () => {
    expect(progressPoints([], TODAY)).toEqual([]);
    const tasks = [
      task(),
      task({ status: "done", completedAt: noon("2026-12-21") }),
      task({ createdAt: noon("2026-12-22") }),
    ];
    expect(progressPoints(tasks, TODAY)).toEqual([
      { date: "2026-12-19", all: 0, done: 0 },
      { date: "2026-12-20", all: 2, done: 0 },
      { date: "2026-12-21", all: 2, done: 1 },
      { date: "2026-12-22", all: 3, done: 1 },
    ]);
  });

  it("keeps a long history short, and counts a task the server dates tomorrow", () => {
    const points = progressPoints(
      [task({ createdAt: noon("2025-01-01") }), task({ createdAt: noon("2026-12-23") })],
      TODAY,
    );
    expect(points.length).toBeLessThanOrEqual(32);
    expect(points[0]).toMatchObject({ all: 0 });
    expect(points.at(-1)).toEqual({ date: TODAY, all: 2, done: 0 });
    const future = progressPoints([task({ createdAt: noon("2026-12-23") })], TODAY);
    expect(future.map((point) => point.all)).toEqual([0, 1]);
  });

  it("marks the axis in whole, round numbers", () => {
    expect(axisTicks(1)).toEqual([0, 1]);
    expect(axisTicks(4)).toEqual([0, 1, 2, 3, 4]);
    expect(axisTicks(5)).toEqual([0, 2, 4, 6]);
    expect(axisTicks(24)).toEqual([0, 10, 20, 30]);
    expect(axisTicks(500)).toEqual([0, 200, 400, 600]);
  });

  it("never rounds a small share down to nothing", () => {
    expect([percentOf(0, 500), percentOf(1, 500), percentOf(1, 3)]).toEqual(["0%", "<1%", "33%"]);
  });
});
