import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import {
  CHART_TYPES,
  changeChartSettings,
  chartGroupsFor,
  chartSplitsFor,
  type ChartGroup,
  type ChartSettings,
  type ChartSplit,
  type ChartType,
  type ProjectChart,
} from "../shared/project-charts";
import type { Task } from "../shared/projects";
import { useIsArchived } from "./archived";
import {
  axisTicks,
  chartBars,
  chartTitle,
  countTasks,
  percentOf,
  progressPoints,
  type ChartBar,
  type ChartBars,
  type ChartColor,
  type ChartKey,
} from "./chart-data";
import {
  BarChartIcon,
  ChartIcon,
  DonutChartIcon,
  LineChartIcon,
  PlusIcon,
  SlidersIcon,
  TrashIcon,
} from "./Icons";
import { PropertyPopup } from "./PropertyPopup";
import { useUserIdentity } from "./user-identity";

const TYPE_OPTIONS: Readonly<Record<ChartType, { label: string; icon: ReactNode }>> = {
  column: { label: "Column", icon: <ChartIcon size={18} /> },
  bar: { label: "Bar", icon: <BarChartIcon size={18} /> },
  donut: { label: "Donut", icon: <DonutChartIcon size={18} /> },
  line: { label: "Progress", icon: <LineChartIcon size={18} /> },
};
const GROUP_LABELS: Readonly<Record<ChartGroup, string>> = {
  status: "Status",
  assignee: "Assignee",
  priority: "Priority",
  due: "Due date",
};

export interface ProjectChartsProps {
  charts: readonly ProjectChart[];
  tasks: readonly Task[];
  /** The Chart whose settings are open. */
  editingId: string | null;
  onEditing: (chartId: string | null) => void;
  onAdd: () => void;
  onChange: (chartId: string, settings: ChartSettings) => void;
  onDelete: (chartId: string) => void;
}

/** The Charts of one Project. Every member sees the same ones. */
export function ProjectCharts({
  charts,
  tasks,
  editingId,
  onEditing,
  onAdd,
  onChange,
  onDelete,
}: ProjectChartsProps): React.JSX.Element {
  const archived = useIsArchived();
  return (
    <div className="charts" data-testid="project-charts">
      {charts.map((chart) => (
        <ChartCard
          key={chart.id}
          chart={chart}
          tasks={tasks}
          editing={editingId === chart.id}
          onEditing={(editing) => onEditing(editing ? chart.id : null)}
          onChange={(settings) => onChange(chart.id, settings)}
          onDelete={() => onDelete(chart.id)}
        />
      ))}
      {charts.length === 0 ? (
        <div className="projects-state">
          <p className="empty-title">No charts yet</p>
          <p className="muted">Charts count the tasks of this project and stay up to date.</p>
          {archived ? null : (
            <button type="button" className="button button--ghost" onClick={onAdd}>
              <PlusIcon size={16} />
              Add a chart
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

function ChartCard({
  chart,
  tasks,
  editing,
  onEditing,
  onChange,
  onDelete,
}: {
  chart: ProjectChart;
  tasks: readonly Task[];
  editing: boolean;
  onEditing: (editing: boolean) => void;
  onChange: (settings: ChartSettings) => void;
  onDelete: () => void;
}): React.JSX.Element {
  const archived = useIsArchived();
  const headingId = useId();
  const button = useRef<HTMLButtonElement>(null);
  // Pressing the button of an open popup dismisses it first; the click must not reopen it.
  const wasEditing = useRef(false);
  const title = chartTitle(chart);
  return (
    <section id={chart.id} className="chart-card" aria-labelledby={headingId} data-testid="chart">
      <div className="chart-head">
        <h4 id={headingId} className="chart-title">
          {title}
        </h4>
        {archived ? null : (
          <button
            ref={button}
            type="button"
            className="button--icon"
            aria-label={`Edit chart: ${title}`}
            title="Edit chart"
            aria-haspopup="dialog"
            aria-expanded={editing}
            onPointerDown={() => {
              wasEditing.current = editing;
            }}
            onClick={() => {
              onEditing(!wasEditing.current);
              wasEditing.current = false;
            }}
          >
            <SlidersIcon size={16} />
          </button>
        )}
      </div>
      <ChartBody chart={chart} tasks={tasks} />
      {editing && !archived ? (
        <PropertyPopup anchor={button} className="chart-settings" onClose={() => onEditing(false)}>
          <ChartSettingsForm settings={chart} onChange={onChange} onDelete={onDelete} />
        </PropertyPopup>
      ) : null}
    </section>
  );
}

function ChartSettingsForm({
  settings,
  onChange,
  onDelete,
}: {
  settings: ChartSettings;
  onChange: (settings: ChartSettings) => void;
  onDelete: () => void;
}): React.JSX.Element {
  const { type, groupBy, splitBy } = settings;
  const change = (update: Partial<ChartSettings>): void =>
    onChange(changeChartSettings(settings, update));
  return (
    <>
      <div className="chart-types" role="group" aria-label="Chart type">
        {CHART_TYPES.map((option) => (
          <button
            key={option}
            type="button"
            className="chart-type"
            aria-pressed={option === type}
            data-autofocus={option === type ? "" : undefined}
            onClick={() => change({ type: option })}
          >
            {TYPE_OPTIONS[option].icon}
            {TYPE_OPTIONS[option].label}
          </button>
        ))}
      </div>
      <ChartChoice
        label="Group by"
        options={chartGroupsFor(type).map((value) => ({ value, label: GROUP_LABELS[value] }))}
        value={groupBy}
        onPick={(value) => change({ groupBy: value })}
      />
      <ChartChoice<ChartSplit | null>
        label="Split by"
        options={chartSplitsFor(settings).map((value) => ({ value, label: GROUP_LABELS[value] }))}
        none="None"
        value={splitBy}
        onPick={(value) => change({ splitBy: value })}
      />
      <button type="button" className="chart-delete" onClick={onDelete}>
        <TrashIcon size={15} />
        Delete chart
      </button>
    </>
  );
}

function ChartChoice<T extends string | null>({
  label,
  options,
  none,
  value,
  onPick,
}: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** The name of the choice that clears the value, when there is one. */
  none?: string;
  value: T | null;
  onPick: (value: T | null) => void;
}): React.JSX.Element | null {
  if (options.length === 0) {
    return null;
  }
  const choices: ReadonlyArray<{ value: T | null; label: string }> =
    none === undefined ? options : [{ value: null, label: none }, ...options];
  return (
    <div className="chart-choice" role="group" aria-label={label}>
      <span className="chart-choice-name" aria-hidden="true">
        {label}
      </span>
      {choices.map((option) => (
        <button
          key={option.label}
          type="button"
          className="chart-option"
          aria-pressed={option.value === value}
          onClick={() => onPick(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function ChartBody({
  chart,
  tasks,
}: {
  chart: ProjectChart;
  tasks: readonly Task[];
}): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  if (chart.type === "line" || chart.groupBy === null) {
    return tasks.length === 0 ? <NoTasks /> : <ProgressLines tasks={tasks} />;
  }
  const data = chartBars(
    tasks,
    chart.groupBy,
    chart.splitBy,
    (person) => resolveUser(person).displayName,
  );
  if (data.total === 0) {
    return <NoTasks open={chart.groupBy === "due"} />;
  }
  return chart.type === "donut" ? (
    <Donut data={data} />
  ) : (
    <Bars data={data} direction={chart.type} />
  );
}

function NoTasks({ open = false }: { open?: boolean }): React.JSX.Element {
  return <p className="muted chart-empty">{open ? "No open tasks." : "No tasks yet."}</p>;
}

function colorVar(color: ChartColor): string {
  return `var(--chart-${color})`;
}

function Legend({ keys }: { keys: readonly ChartKey[] }): React.JSX.Element {
  return (
    <ul className="chart-legend">
      {keys.map(({ key, label, color }) => (
        <li key={key}>
          <span className="chart-swatch" style={{ background: colorVar(color) }} />
          {label}
        </li>
      ))}
    </ul>
  );
}

interface TipRow {
  label: string;
  value: string;
  color?: ChartColor;
}

/** The figures of one bar or day, next to it and inside the window. */
function ChartTip({ title, rows }: { title: string; rows: readonly TipRow[] }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = (): void => {
      const tip = ref.current;
      const mark = tip?.parentElement;
      if (tip == null || mark == null) {
        return;
      }
      const box = mark.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = tip;
      const left = box.left + box.width / 2 - width / 2;
      const above = box.top - height - 6;
      tip.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
      tip.style.top = `${above >= 8 ? above : box.bottom + 6}px`;
    };
    place();
    window.addEventListener("scroll", place, true);
    return () => window.removeEventListener("scroll", place, true);
  });
  return (
    <div ref={ref} className="chart-tip" aria-hidden="true">
      <div className="chart-tip-title">{title}</div>
      {rows.map(({ label, value, color }) => (
        <div key={label} className="chart-tip-row">
          {color === undefined ? null : (
            <span className="chart-tip-key" style={{ background: colorVar(color) }} />
          )}
          <b>{value}</b>
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * The marks of one Chart: pointing at, tapping, or focusing one shows its
 * figures. The Chart is one Tab stop, and the arrow keys move between marks.
 */
function useMarks(count: number): {
  active: number | null;
  markProps: (index: number) => React.HTMLAttributes<HTMLElement> & { "data-mark": "" };
} {
  const [active, setActive] = useState<number | null>(null);
  const [tabStop, setTabStop] = useState(0);
  const shown = active !== null && active < count ? active : null;
  const clear = (): void => setActive(null);
  return {
    active: shown,
    markProps: (index) => ({
      role: "img",
      tabIndex: index === Math.min(tabStop, count - 1) ? 0 : -1,
      "data-mark": "",
      onPointerEnter: () => setActive(index),
      onPointerLeave: (event) => {
        // A finger leaves as it lifts; what it tapped stays until something else is.
        if (event.pointerType === "mouse") {
          clear();
        }
      },
      onFocus: () => {
        setTabStop(index);
        setActive(index);
      },
      onBlur: clear,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (event.key === "Escape") {
          clear();
        } else if (move !== undefined) {
          event.preventDefault();
          const marks = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>(
            ":scope > [data-mark]",
          );
          marks?.[index + move]?.focus();
        }
      },
    }),
  };
}

function barTip(bar: ChartBar, isSplit: boolean, total: number): TipRow[] {
  const all = {
    label: `${bar.count === 1 ? "task" : "tasks"}, ${percentOf(bar.count, total)}`,
    value: String(bar.count),
  };
  return isSplit
    ? [
        all,
        ...bar.parts.map(({ label, count, color }) => ({ label, value: String(count), color })),
      ]
    : [all];
}

function barName(bar: ChartBar, isSplit: boolean): string {
  const parts = isSplit ? bar.parts.map(({ label, count }) => `${label} ${count}`) : [];
  return `${bar.label}: ${[countTasks(bar.count), ...parts].join(", ")}`;
}

/** Upright columns, or bars that lie down and leave room for long names. */
function Bars({
  data: { bars, splits, total },
  direction,
}: {
  data: ChartBars;
  direction: "column" | "bar";
}): React.JSX.Element {
  const { active, markProps } = useMarks(bars.length);
  const max = Math.max(...bars.map((bar) => bar.count));
  const isSplit = splits.length > 0;
  return (
    <>
      <div className={`chart-bars chart-bars--${direction}`}>
        {bars.map((bar, index) => (
          <div
            key={bar.key}
            className="chart-bar"
            aria-label={barName(bar, isSplit)}
            data-active={active === index ? "" : undefined}
            {...markProps(index)}
          >
            <span className="chart-bar-label" title={bar.label}>
              {bar.label}
            </span>
            <span className="chart-bar-track">
              <span
                className="chart-bar-fill"
                style={{ "--share": bar.count / max } as CSSProperties}
              >
                {bar.parts.map((part) => (
                  <span
                    key={part.key}
                    style={{ flexGrow: part.count, background: colorVar(part.color) }}
                  />
                ))}
              </span>
              <span className="chart-bar-value">{bar.count}</span>
            </span>
            {active === index ? (
              <ChartTip title={bar.label} rows={barTip(bar, isSplit, total)} />
            ) : null}
          </div>
        ))}
      </div>
      {isSplit ? <Legend keys={splits} /> : null}
    </>
  );
}

const DONUT_RADIUS = 40;
const DONUT_LENGTH = 2 * Math.PI * DONUT_RADIUS;
const DONUT_GAP = 1.5;

/** A donut with its figures beside it, so nothing has to be pointed at. */
function Donut({ data: { bars, total } }: { data: ChartBars }): React.JSX.Element {
  const [active, setActive] = useState<string | null>(null);
  const shown = bars.filter((bar) => bar.count > 0);
  let before = 0;
  const arcs = shown.map(({ key, color, count }) => {
    const start = (before / total) * DONUT_LENGTH;
    const length = (count / total) * DONUT_LENGTH;
    before += count;
    const gap = shown.length > 1 ? DONUT_GAP : 0;
    return { key, color, start, length: Math.max(length - gap, 0.5) };
  });
  const dimmed = (key: string): "" | undefined =>
    active !== null && active !== key ? "" : undefined;
  return (
    <div className="chart-donut" onPointerLeave={() => setActive(null)}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        {arcs.map(({ key, color, start, length }) => (
          <circle
            key={key}
            cx="50"
            cy="50"
            r={DONUT_RADIUS}
            stroke={colorVar(color)}
            strokeDasharray={`${length} ${DONUT_LENGTH - length}`}
            strokeDashoffset={-start}
            data-dimmed={dimmed(key)}
            onPointerEnter={() => setActive(key)}
          />
        ))}
        <text x="50" y="51" className="chart-donut-total">
          {total}
        </text>
        <text x="50" y="63" className="chart-donut-unit">
          {total === 1 ? "task" : "tasks"}
        </text>
      </svg>
      <ul className="chart-shares">
        {bars.map(({ key, label, color, count }) => (
          <li key={key} data-dimmed={dimmed(key)} onPointerEnter={() => setActive(key)}>
            <span className="chart-swatch" style={{ background: colorVar(color) }} />
            <span className="chart-share-name">{label}</span>
            <b>{count}</b>
            <span className="chart-share-percent">{percentOf(count, total)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function shortDate(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  });
}

const PROGRESS_KEYS = [
  { key: "all", label: "All tasks", color: "blue" },
  { key: "done", label: "Done", color: "green" },
] as const satisfies readonly ChartKey[];

/** All Tasks and done Tasks over time; the space between the lines is what is left. */
function ProgressLines({ tasks }: { tasks: readonly Task[] }): React.JSX.Element {
  const points = progressPoints(tasks);
  const { active, markProps } = useMarks(points.length);
  const ticks = axisTicks(tasks.length);
  const top = ticks.at(-1)!;
  const x = (index: number): number => (index / (points.length - 1)) * 100;
  const y = (count: number): number => 100 - (count / top) * 100;
  const path = (key: "all" | "done"): string =>
    points.map((point, index) => `${index === 0 ? "M" : "L"}${x(index)} ${y(point[key])}`).join("");
  const marked = active ?? points.length - 1;
  const last = points.length - 1;
  return (
    <>
      <div className="chart-lines">
        <div className="chart-plot">
          {ticks.map((tick) => (
            <span key={tick} className="chart-tick" style={{ top: `${y(tick)}%` }} aria-hidden="true">
              {tick}
            </span>
          ))}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path className="chart-area" d={`${path("done")}L100 100L0 100Z`} />
            {PROGRESS_KEYS.map(({ key, color }) => (
              <path key={key} className="chart-line" stroke={colorVar(color)} d={path(key)} />
            ))}
          </svg>
          {active === null ? null : (
            <span className="chart-crosshair" style={{ left: `${x(active)}%` }} />
          )}
          {PROGRESS_KEYS.map(({ key, color }) => (
            <span
              key={key}
              className="chart-dot"
              style={{
                left: `${x(marked)}%`,
                top: `${y(points[marked]![key])}%`,
                background: colorVar(color),
              }}
            />
          ))}
          <div className="chart-days">
            {points.map((point, index) => (
              <div
                key={point.date}
                className="chart-day"
                aria-label={`${shortDate(point.date)}: ${countTasks(point.all)}, ${point.done} done`}
                {...markProps(index)}
              >
                {active === index ? (
                  <ChartTip
                    title={shortDate(point.date)}
                    rows={PROGRESS_KEYS.map(({ key, label, color }) => ({
                      label,
                      color,
                      value: String(point[key]),
                    }))}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </div>
        <div className="chart-dates" aria-hidden="true">
          <span>{shortDate(points[0]!.date)}</span>
          <span>{shortDate(points[last]!.date)}</span>
        </div>
      </div>
      <Legend keys={PROGRESS_KEYS} />
    </>
  );
}
