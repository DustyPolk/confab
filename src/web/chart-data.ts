/** Works out what the Charts of a Project show from its Tasks. */
import type { MessageAuthor } from "../shared/api";
import type { ChartGroup, ChartSettings, ChartSplit } from "../shared/project-charts";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  type Task,
} from "../shared/projects";
import { todayDate } from "./project-state";

/** People past this many are added up as one group. */
export const MAX_ASSIGNEE_GROUPS = 10;
/** A progress line has at most about this many points. */
const MAX_PROGRESS_STEPS = 30;

export type ChartColor = "gray" | "blue" | "red" | "green" | "yellow";

/** One value of a status, priority, or other set of groups. */
export interface ChartKey {
  key: string;
  label: string;
  color: ChartColor;
}

export interface ChartPart extends ChartKey {
  count: number;
}

export interface ChartBar extends ChartPart {
  /** How the bar is split, without empty parts. A bar that is not split has one part. */
  parts: ChartPart[];
}

export interface ChartBars {
  bars: ChartBar[];
  /** The values the bars are split by, for the legend. Empty when they are not split. */
  splits: ChartKey[];
  total: number;
}

const STATUS_COLORS = { todo: "gray", in_progress: "blue", blocked: "red", done: "green" } as const;
const PRIORITY_COLORS = { none: "gray", low: "green", medium: "yellow", high: "red" } as const;

const STATUS_KEYS: readonly ChartKey[] = TASK_STATUSES.map((status) => ({
  key: status,
  label: TASK_STATUS_LABELS[status],
  color: STATUS_COLORS[status],
}));
/** From most to least urgent. */
const PRIORITY_KEYS: readonly ChartKey[] = [...TASK_PRIORITIES].reverse().map((priority) => ({
  key: priority,
  label: TASK_PRIORITY_LABELS[priority],
  color: PRIORITY_COLORS[priority],
}));
const DUE_KEYS: readonly ChartKey[] = [
  { key: "overdue", label: "Overdue", color: "red" },
  { key: "this_week", label: "This week", color: "blue" },
  { key: "next_week", label: "Next week", color: "blue" },
  { key: "later", label: "Later", color: "blue" },
  { key: "none", label: "No date", color: "gray" },
];

const GROUP_NAMES: Readonly<Record<ChartGroup, string>> = {
  status: "status",
  assignee: "assignee",
  priority: "priority",
  due: "due date",
};

/** What a Chart shows, such as "Tasks by assignee and status". */
export function chartTitle({ type, groupBy, splitBy }: ChartSettings): string {
  if (type === "line" || groupBy === null) {
    return "Progress over time";
  }
  const what = groupBy === "due" ? "Open tasks" : "Tasks";
  const split = splitBy === null ? "" : ` and ${GROUP_NAMES[splitBy]}`;
  return `${what} by ${GROUP_NAMES[groupBy]}${split}`;
}

export function countTasks(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`;
}

export function percentOf(count: number, total: number): string {
  const percent = (count / total) * 100;
  return percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

export function shiftDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

/** Weeks start on Sunday, as in the due date calendar. */
function dueKey(dueDate: string | null, today: string): string {
  if (dueDate === null) {
    return "none";
  }
  const saturday = shiftDate(today, 6 - new Date(`${today}T00:00:00.000Z`).getUTCDay());
  if (dueDate < today) {
    return "overdue";
  }
  if (dueDate <= saturday) {
    return "this_week";
  }
  return dueDate <= shiftDate(saturday, 7) ? "next_week" : "later";
}

function splitKeys(split: ChartSplit): readonly ChartKey[] {
  return split === "status" ? STATUS_KEYS : PRIORITY_KEYS;
}

function toBar(group: ChartKey, tasks: readonly Task[], split: ChartSplit | null): ChartBar {
  const parts =
    split === null
      ? [{ ...group, count: tasks.length }]
      : splitKeys(split).map((key) => ({
          ...key,
          count: tasks.filter((task) => task[split] === key.key).length,
        }));
  return { ...group, count: tasks.length, parts: parts.filter((part) => part.count > 0) };
}

/** People by their number of Tasks, then the rest of them, then nobody. */
function assigneeBars(
  tasks: readonly Task[],
  split: ChartSplit | null,
  nameOf: (person: MessageAuthor) => string,
): ChartBar[] {
  const people = new Map<string, { label: string; tasks: Task[] }>();
  const unassigned: Task[] = [];
  for (const task of tasks) {
    if (task.assignee === null) {
      unassigned.push(task);
      continue;
    }
    const known = people.get(task.assignee.id);
    if (known === undefined) {
      people.set(task.assignee.id, { label: nameOf(task.assignee), tasks: [task] });
    } else {
      known.tasks.push(task);
    }
  }
  const ranked = [...people].sort(
    ([, a], [, b]) => b.tasks.length - a.tasks.length || a.label.localeCompare(b.label),
  );
  // One person over the limit is shown by name: "1 other" would take the same room.
  const shown = ranked.length > MAX_ASSIGNEE_GROUPS + 1 ? MAX_ASSIGNEE_GROUPS : ranked.length;
  const bars = ranked
    .slice(0, shown)
    .map(([id, person]) => toBar({ key: id, label: person.label, color: "blue" }, person.tasks, split));
  const others = ranked.slice(shown);
  if (others.length > 0) {
    const group: ChartKey = { key: "others", label: `${others.length} others`, color: "blue" };
    bars.push(toBar(group, others.flatMap(([, person]) => person.tasks), split));
  }
  if (unassigned.length > 0) {
    bars.push(toBar({ key: "unassigned", label: "Unassigned", color: "gray" }, unassigned, split));
  }
  return bars;
}

/** The bars or donut parts of a Chart. `today` decides what is overdue. */
export function chartBars(
  tasks: readonly Task[],
  groupBy: ChartGroup,
  splitBy: ChartSplit | null,
  nameOf: (person: MessageAuthor) => string,
  today: string = todayDate(),
): ChartBars {
  // A finished Task is no longer due.
  const counted = groupBy === "due" ? tasks.filter((task) => task.status !== "done") : tasks;
  let bars: ChartBar[];
  if (groupBy === "assignee") {
    bars = assigneeBars(counted, splitBy, nameOf);
  } else if (groupBy === "due") {
    bars = DUE_KEYS.map((group) =>
      toBar(group, counted.filter((task) => dueKey(task.dueDate, today) === group.key), splitBy),
    );
  } else {
    bars = splitKeys(groupBy).map((group) =>
      toBar(group, counted.filter((task) => task[groupBy] === group.key), splitBy),
    );
  }
  const used = new Set(bars.flatMap((bar) => bar.parts.map((part) => part.key)));
  return {
    bars,
    splits: splitBy === null ? [] : splitKeys(splitBy).filter(({ key }) => used.has(key)),
    total: counted.length,
  };
}

export interface ProgressPoint {
  date: string;
  /** Tasks that existed at the end of that day. */
  all: number;
  /** Tasks that were done by then. */
  done: number;
}

/**
 * How many of today's Tasks existed and were done on each day up to today.
 * Deleted Tasks do not count, and a Task that was reopened counts as never done.
 */
export function progressPoints(
  tasks: readonly Task[],
  today: string = todayDate(),
): ProgressPoint[] {
  if (tasks.length === 0) {
    return [];
  }
  const localDate = (time: string): string => todayDate(new Date(time));
  const created = tasks.map((task) => localDate(task.createdAt));
  const completed = tasks.flatMap(({ completedAt }) =>
    completedAt === null ? [] : [localDate(completedAt)],
  );
  const first = created.reduce((a, b) => (a < b ? a : b));
  const days = Math.max(0, Math.round((Date.parse(today) - Date.parse(first)) / 86_400_000));
  const step = Math.max(1, Math.ceil(days / MAX_PROGRESS_STEPS));
  // One step more than needed, so the lines start from zero.
  const steps = Math.ceil((days + 1) / step);
  return Array.from({ length: steps + 1 }, (_, index) => {
    const date = shiftDate(today, (index - steps) * step);
    const isLast = index === steps;
    // The server's clock may be ahead of this device: today's point counts everything.
    const upTo = (dates: readonly string[]): number =>
      isLast ? dates.length : dates.filter((entry) => entry <= date).length;
    return { date, all: upTo(created), done: upTo(completed) };
  });
}

/** Whole-number axis marks from 0 to at least `max`, with at most four steps. */
export function axisTicks(max: number): number[] {
  let step = 1;
  for (let power = 1; step * 4 < max; power *= 10) {
    step = [2 * power, 5 * power, 10 * power].find((size) => size * 4 >= max) ?? step;
  }
  return Array.from({ length: Math.max(1, Math.ceil(max / step)) + 1 }, (_, index) => index * step);
}
