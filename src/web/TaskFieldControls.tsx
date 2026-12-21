import type { MessageAuthor } from "../shared/api";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  type TaskPriority,
  type TaskStatus,
} from "../shared/projects";

interface ControlProps<T> {
  id?: string;
  /** Accessible name when no visible label points at `id`. */
  label?: string;
  value: T;
  onChange: (value: T) => void;
}

export function StatusSelect({ id, label, value, onChange }: ControlProps<TaskStatus>) {
  return (
    <select
      id={id}
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as TaskStatus)}
    >
      {TASK_STATUSES.map((status) => (
        <option key={status} value={status}>
          {TASK_STATUS_LABELS[status]}
        </option>
      ))}
    </select>
  );
}

export function PrioritySelect({ id, label, value, onChange }: ControlProps<TaskPriority>) {
  return (
    <select
      id={id}
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as TaskPriority)}
    >
      {TASK_PRIORITIES.map((priority) => (
        <option key={priority} value={priority}>
          {TASK_PRIORITY_LABELS[priority]}
        </option>
      ))}
    </select>
  );
}

export function AssigneeSelect({
  id,
  label,
  value,
  current,
  members,
  onChange,
}: ControlProps<string | null> & {
  /** The saved assignee, who may have left the Channel since. */
  current: MessageAuthor | null;
  members: readonly MessageAuthor[];
}) {
  const hasLeft = current !== null && !members.some((member) => member.id === current.id);
  return (
    <select
      id={id}
      aria-label={label}
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
    >
      <option value="">Unassigned</option>
      {hasLeft ? <option value={current.id}>{current.displayName}</option> : null}
      {members.map((member) => (
        <option key={member.id} value={member.id}>
          {member.displayName}
        </option>
      ))}
    </select>
  );
}
