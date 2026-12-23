import { useId, useRef, useState, type ReactNode } from "react";

import type { MessageAuthor } from "../shared/api";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "../shared/projects";
import { useIsArchived } from "./archived";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "./Icons";
import {
  calendarDays,
  formatDueDate,
  isOverdue,
  shiftMonth,
  todayDate,
} from "./project-state";
import { PropertyPopup } from "./PropertyPopup";
import { useUserIdentity } from "./user-identity";
import { isBot } from "../shared/bots";
import { UserAvatar } from "./UserAvatar";

/** Lists longer than this get a search field. */
const SEARCH_THRESHOLD = 7;

export function StatusTag({ status }: { status: TaskStatus }): React.JSX.Element {
  return (
    <span className="tag tag--status" data-status={status}>
      {TASK_STATUS_LABELS[status]}
    </span>
  );
}

export function PriorityTag({ priority }: { priority: TaskPriority }): React.JSX.Element | null {
  return priority === "none" ? null : (
    <span className="tag" data-priority={priority}>
      {TASK_PRIORITY_LABELS[priority]}
    </span>
  );
}

export function PersonLabel({ person }: { person: MessageAuthor }): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const { avatar, displayName } = resolveUser(person);
  return (
    <span className="person">
      <UserAvatar avatar={avatar} size="xs" />
      <span className="person-name">{displayName}</span>
    </span>
  );
}

export function DueDateLabel({
  task,
}: {
  task: Pick<Task, "dueDate" | "status">;
}): React.JSX.Element | null {
  if (task.dueDate === null) {
    return null;
  }
  const overdue = isOverdue(task);
  return (
    <time className={overdue ? "due due--overdue" : "due"} dateTime={task.dueDate}>
      {overdue ? <span className="sr-only">Overdue: </span> : null}
      {formatDueDate(task.dueDate)}
    </time>
  );
}

interface FieldProps {
  /** Accessible name, such as "Status of Write copy". */
  label: string;
  /** Shown in place of an unset value. */
  empty?: string;
}

/** The clickable value of one property, which opens its editor. */
function PropertyButton({
  label,
  valueText,
  empty,
  isSet,
  value,
  popupRole,
  popup,
}: FieldProps & {
  valueText: string;
  isSet: boolean;
  value: ReactNode;
  popupRole: "listbox" | "dialog";
  popup: (close: () => void, anchor: React.RefObject<HTMLButtonElement | null>) => ReactNode;
}): React.JSX.Element {
  const archived = useIsArchived();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // Pressing the button of an open popup dismisses it first; the click must not reopen it.
  const wasOpen = useRef(false);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="property"
        aria-label={`${label}: ${valueText}`}
        aria-haspopup={popupRole}
        aria-expanded={open}
        disabled={archived}
        onPointerDown={() => {
          wasOpen.current = open;
        }}
        onClick={() => {
          setOpen(!wasOpen.current);
          wasOpen.current = false;
        }}
      >
        {isSet ? value : <span className="property-empty">{empty}</span>}
      </button>
      {open && !archived ? popup(() => setOpen(false), button) : null}
    </>
  );
}

interface Option<T> {
  value: T;
  text: string;
  node: ReactNode;
}

function OptionList<T>({
  label,
  options,
  value,
  onPick,
}: {
  label: string;
  options: readonly Option<T>[];
  value: T;
  onPick: (value: T) => void;
}): React.JSX.Element {
  const id = useId();
  const searchable = options.length > SEARCH_THRESHOLD;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      options.findIndex((option) => option.value === value),
    ),
  );
  const needle = query.trim().toLowerCase();
  const shown =
    needle === ""
      ? options
      : options.filter((option) => option.text.toLowerCase().includes(needle));
  const activeId = shown[active] === undefined ? undefined : `${id}-${active}`;

  function move(index: number): void {
    setActive(index);
    document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: "nearest" });
  }

  function handleKeyDown(event: React.KeyboardEvent): void {
    const last = shown.length - 1;
    if (event.key === "ArrowDown") {
      move(active >= last ? 0 : active + 1);
    } else if (event.key === "ArrowUp") {
      move(active <= 0 ? last : active - 1);
    } else if (event.key === "Enter" || (event.key === " " && !searchable)) {
      const option = shown[active];
      if (option !== undefined) {
        onPick(option.value);
      }
    } else {
      return;
    }
    event.preventDefault();
  }

  return (
    <div onKeyDown={handleKeyDown}>
      {searchable ? (
        <input
          className="option-search"
          type="text"
          role="combobox"
          aria-label={`Search ${label}`}
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={activeId}
          placeholder="Search…"
          autoComplete="off"
          data-autofocus=""
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
        />
      ) : null}
      <div
        id={id}
        className="option-list"
        role="listbox"
        aria-label={label}
        aria-activedescendant={searchable ? undefined : activeId}
        tabIndex={searchable ? undefined : -1}
        data-autofocus={searchable ? undefined : ""}
      >
        {shown.map((option, index) => (
          <div
            key={String(option.value)}
            id={`${id}-${index}`}
            className="option"
            role="option"
            aria-selected={option.value === value}
            data-active={index === active ? "" : undefined}
            onPointerMove={() => setActive(index)}
            onClick={() => onPick(option.value)}
          >
            {option.node}
            {option.value === value ? <CheckIcon size={14} /> : null}
          </div>
        ))}
        {shown.length === 0 ? <p className="option-none">No results</p> : null}
      </div>
    </div>
  );
}

function OptionField<T>({
  label,
  empty,
  options,
  value,
  isSet,
  onChange,
}: FieldProps & {
  options: readonly Option<T>[];
  value: T;
  isSet: boolean;
  onChange: (value: T) => void;
}): React.JSX.Element {
  const current = options.find((option) => option.value === value);
  return (
    <PropertyButton
      label={label}
      empty={empty}
      valueText={current?.text ?? "None"}
      isSet={isSet}
      value={current?.node}
      popupRole="listbox"
      popup={(close, anchor) => (
        <PropertyPopup anchor={anchor} onClose={close}>
          <OptionList
            label={label}
            options={options}
            value={value}
            onPick={(picked) => {
              close();
              anchor.current?.focus();
              if (picked !== value) {
                onChange(picked);
              }
            }}
          />
        </PropertyPopup>
      )}
    />
  );
}

const STATUS_OPTIONS = TASK_STATUSES.map((status) => ({
  value: status,
  text: TASK_STATUS_LABELS[status],
  node: <StatusTag status={status} />,
}));

export function StatusField(
  props: FieldProps & { value: TaskStatus; onChange: (value: TaskStatus) => void },
): React.JSX.Element {
  return <OptionField {...props} options={STATUS_OPTIONS} isSet />;
}

/** Also changes the status, for a board card, whose column already shows it. */
export function MoveField(
  props: FieldProps & { value: TaskStatus; onChange: (value: TaskStatus) => void },
): React.JSX.Element {
  return <OptionField {...props} options={STATUS_OPTIONS} empty="Move" isSet={false} />;
}

const PRIORITY_OPTIONS = TASK_PRIORITIES.map((priority) => ({
  value: priority,
  text: TASK_PRIORITY_LABELS[priority],
  node:
    priority === "none" ? (
      <span className="option-clear">{TASK_PRIORITY_LABELS.none}</span>
    ) : (
      <PriorityTag priority={priority} />
    ),
}));

export function PriorityField(
  props: FieldProps & { value: TaskPriority; onChange: (value: TaskPriority) => void },
): React.JSX.Element {
  return <OptionField {...props} options={PRIORITY_OPTIONS} isSet={props.value !== "none"} />;
}

export function AssigneeField({
  current,
  members,
  onChange,
  ...field
}: FieldProps & {
  /** The saved assignee, who may have left the Channel since. */
  current: MessageAuthor | null;
  members: readonly MessageAuthor[];
  onChange: (value: string | null) => void;
}): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const hasLeft = current !== null && !members.some((member) => member.id === current.id);
  // A bot can't be assigned a Task.
  const assignable = members.filter((member) => !isBot(member.id));
  const people = hasLeft ? [current, ...assignable] : assignable;
  const options: Option<string | null>[] = [
    { value: null, text: "Unassigned", node: <span className="option-clear">Unassigned</span> },
    ...people.map((person) => ({
      value: person.id,
      text: resolveUser(person).displayName,
      node: <PersonLabel person={person} />,
    })),
  ];
  return (
    <OptionField
      {...field}
      options={options}
      value={current?.id ?? null}
      isSet={current !== null}
      onChange={onChange}
    />
  );
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function Calendar({
  value,
  onPick,
}: {
  value: string | null;
  onPick: (value: string | null, done: boolean) => void;
}): React.JSX.Element {
  const today = todayDate();
  const [month, setMonth] = useState((value ?? today).slice(0, 7));
  const [typed, setTyped] = useState(value ?? "");
  const monthName = new Date(`${month}-01T00:00:00.000Z`).toLocaleDateString(undefined, {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  });
  return (
    <div className="calendar">
      <input
        type="date"
        className="calendar-input"
        aria-label="Date"
        data-autofocus=""
        value={typed}
        onChange={(event) => {
          const next = event.target.value;
          setTyped(next);
          // While a year is typed its first digits already form a date, such as year 2.
          if (next >= "1000") {
            setMonth(next.slice(0, 7));
            onPick(next, false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onPick(typed === "" ? null : typed >= "1000" ? typed : value, true);
          }
        }}
      />
      <div className="calendar-head">
        <span className="calendar-month" aria-live="polite">
          {monthName}
        </span>
        <button
          type="button"
          aria-label="Previous month"
          onClick={() => setMonth(shiftMonth(month, -1))}
        >
          <ChevronLeftIcon size={14} />
        </button>
        <button type="button" aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))}>
          <ChevronRightIcon size={14} />
        </button>
      </div>
      <div className="calendar-grid">
        {WEEKDAYS.map((day) => (
          <span key={day} className="calendar-weekday" aria-hidden="true">
            {day}
          </span>
        ))}
        {calendarDays(month).map((day) => (
          <button
            key={day}
            type="button"
            className="calendar-day"
            aria-label={formatDueDate(day)}
            aria-pressed={day === value}
            data-today={day === today ? "" : undefined}
            data-outside={day.startsWith(month) ? undefined : ""}
            onClick={() => onPick(day, true)}
          >
            {Number(day.slice(8))}
          </button>
        ))}
      </div>
      {value !== null ? (
        <button type="button" className="calendar-clear" onClick={() => onPick(null, true)}>
          Clear
        </button>
      ) : null}
    </div>
  );
}

export function DueDateField({
  task,
  onChange,
  ...field
}: FieldProps & {
  task: Pick<Task, "dueDate" | "status">;
  onChange: (value: string | null) => void;
}): React.JSX.Element {
  return (
    <PropertyButton
      {...field}
      valueText={
        task.dueDate === null
          ? "None"
          : `${isOverdue(task) ? "Overdue, " : ""}${formatDueDate(task.dueDate)}`
      }
      isSet={task.dueDate !== null}
      value={<DueDateLabel task={task} />}
      popupRole="dialog"
      popup={(close, anchor) => (
        <PropertyPopup anchor={anchor} onClose={close}>
          <Calendar
            value={task.dueDate}
            onPick={(date, done) => {
              if (done) {
                close();
                anchor.current?.focus();
              }
              if (date !== task.dueDate) {
                onChange(date);
              }
            }}
          />
        </PropertyPopup>
      )}
    />
  );
}
