/**
 * Shared contract for the Charts of a Project: what a Chart can show and how
 * its settings are checked. The figures themselves are worked out by the web
 * client from the Tasks it already has.
 */
import { hasExactKeys } from "./avatar";

export const MAX_CHARTS_PER_PROJECT = 12;

export const CHART_TYPES = ["column", "bar", "donut", "line"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const CHART_GROUPS = ["status", "assignee", "priority", "due"] as const;
export type ChartGroup = (typeof CHART_GROUPS)[number];

/** Only values with a fixed, small set of colors can split a bar. */
export const CHART_SPLITS = ["status", "priority"] as const;
export type ChartSplit = (typeof CHART_SPLITS)[number];

/**
 * Column and bar Charts count Tasks per group, each optionally split. A donut
 * shows the shares of a status or priority. A line shows all Tasks and done
 * Tasks over time, so it has nothing to choose.
 */
export interface ChartSettings {
  type: ChartType;
  groupBy: ChartGroup | null;
  splitBy: ChartSplit | null;
}

export interface ProjectChart extends ChartSettings {
  id: string;
}

const SETTINGS_KEYS = ["groupBy", "splitBy", "type"] as const;

function includes<T>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

/** The groups a Chart type can show; empty when it has no choice. */
export function chartGroupsFor(type: ChartType): readonly ChartGroup[] {
  switch (type) {
    case "column":
    case "bar":
      return CHART_GROUPS;
    case "donut":
      return CHART_SPLITS;
    case "line":
      return [];
  }
}

/** The ways the bars of a Chart can be split; empty when they cannot. */
export function chartSplitsFor({ type, groupBy }: ChartSettings): readonly ChartSplit[] {
  return type === "column" || type === "bar"
    ? CHART_SPLITS.filter((split) => split !== groupBy)
    : [];
}

/** Changes some settings and drops the ones that no longer fit. */
export function changeChartSettings(
  current: ChartSettings,
  change: Partial<ChartSettings>,
): ChartSettings {
  const { type, groupBy, splitBy } = { ...current, ...change };
  const groups = chartGroupsFor(type);
  const next: ChartSettings = {
    type,
    groupBy: groupBy !== null && groups.includes(groupBy) ? groupBy : (groups[0] ?? null),
    splitBy: null,
  };
  if (splitBy !== null && chartSplitsFor(next).includes(splitBy)) {
    next.splitBy = splitBy;
  }
  return next;
}

function hasValidSettings(value: Record<string, unknown>): boolean {
  const { type, groupBy, splitBy } = value;
  if (!includes(CHART_TYPES, type)) {
    return false;
  }
  const groups = chartGroupsFor(type);
  if (groups.length === 0 ? groupBy !== null : !includes(groups, groupBy)) {
    return false;
  }
  return (
    splitBy === null ||
    includes(chartSplitsFor({ type, groupBy: groupBy as ChartGroup | null, splitBy: null }), splitBy)
  );
}

/** Checks a request body of exactly `{ type, groupBy, splitBy }`. */
export function readChartSettings(raw: Record<string, unknown>): ChartSettings | null {
  return hasExactKeys(raw, SETTINGS_KEYS) && hasValidSettings(raw)
    ? {
        type: raw.type as ChartType,
        groupBy: raw.groupBy as ChartGroup | null,
        splitBy: raw.splitBy as ChartSplit | null,
      }
    : null;
}

export function isProjectChart(value: unknown): value is ProjectChart {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const chart = value as Record<string, unknown>;
  return (
    hasExactKeys(chart, ["id", ...SETTINGS_KEYS]) &&
    typeof chart.id === "string" &&
    chart.id.length > 0 &&
    hasValidSettings(chart)
  );
}
