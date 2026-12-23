import { useEffect, useId, useRef, useState } from "react";

import type { ChannelSummary, MemberDirectoryEntry, Message } from "../shared/api";
import {
  MAX_PROJECTS_PER_CHANNEL,
  MAX_TASKS_PER_PROJECT,
  PROJECT_NAME_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type Project,
} from "../shared/projects";
import { ApiRequestError } from "./api";
import { LoadingNote } from "./connection";
import { FormField } from "./FormField";
import { CalendarIcon, UsersIcon } from "./Icons";
import type { AccessEndHandlers } from "./live-resource";
import { createTask } from "./projects-api";
import { channelProjectsPath, handleSpaLinkClick } from "./router";
import { draftTaskFrom } from "./task-draft";
import { AssigneeField, DueDateField } from "./TaskFieldControls";
import { PropertyRow } from "./TaskPage";
import { useProjectList, useProjectListStore } from "./use-projects";

export interface CreateTaskFormProps extends AccessEndHandlers {
  channel: ChannelSummary;
  message: Message;
  /** The Channel's members, or null while they are not known. */
  members: readonly MemberDirectoryEntry[] | null;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onNavigate: (path: string) => void;
  onClose: () => void;
}

/** The choice in the list of Projects that makes a new one. */
const NEW_PROJECT = "";

/** The Project last used in each Channel, until the tab is closed. */
const lastUsed = new Map<string, string>();

function firstChoice(channelId: string, projects: readonly Project[]): string {
  const last = projects.find(({ id }) => id === lastUsed.get(channelId));
  return (last ?? projects.at(-1))?.id ?? NEW_PROJECT;
}

export function CreateTaskForm({
  channel,
  message,
  members,
  busy,
  onBusy,
  onNavigate,
  onClose,
  onSignedOut,
  onAccessLost,
}: CreateTaskFormProps): React.JSX.Element {
  const id = useId();
  const store = useProjectListStore(channel.id, { onSignedOut, onAccessLost });
  const { projects, error: loadError, retry, create } = useProjectList(channel.id, store);
  const [draft] = useState(() => draftTaskFrom(message));
  const [choice, setChoice] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [title, setTitle] = useState(draft.title);
  const [description, setDescription] = useState(draft.description);
  const [assigneeId, setAssigneeId] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<{ project: Project; taskId: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const openLink = useRef<HTMLAnchorElement>(null);

  useEffect(() => form.current?.querySelector<HTMLInputElement>("[name=title]")?.focus(), []);
  useEffect(() => openLink.current?.focus(), [created]);

  // Chosen once, so that a Project somebody else makes meanwhile doesn't change it.
  if (
    projects !== null &&
    (choice === null || (choice !== NEW_PROJECT && !projects.some((project) => project.id === choice)))
  ) {
    setChoice(firstChoice(channel.id, projects));
  }
  const chosen = projects?.find((project) => project.id === choice) ?? null;
  const isFull = chosen !== null && chosen.taskCount >= MAX_TASKS_PER_PROJECT;
  const noMoreProjects = projects !== null && projects.length >= MAX_PROJECTS_PER_CHANNEL;

  /** A reason goes away once the Member starts to correct it. */
  function edit(field: string, set: (value: string) => void): (value: string) => void {
    return (value) => {
      set(value);
      setFields(({ [field]: _corrected, ...rest }) => rest);
    };
  }

  async function submit(): Promise<void> {
    if (busy || projects === null) {
      return;
    }
    onBusy(true);
    setError(null);
    setFields({});
    try {
      let project = chosen;
      if (project === null) {
        project = await create(projectName);
        // Trying again after a failure must not make a second Project.
        setChoice(project.id);
      }
      const result = await createTask(project.id, {
        title,
        description,
        assigneeId,
        dueDate,
        messageId: message.id,
      });
      lastUsed.set(channel.id, project.id);
      setCreated({ project: result.project, taskId: result.task.id });
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      const refused = caught instanceof ApiRequestError ? caught : null;
      const { name, title: badTitle, description: badText, ...others } = refused?.fields ?? {};
      const shown = Object.entries({ name, title: badTitle, description: badText }).flatMap(
        ([field, reason]) => (reason === undefined ? [] : [[field, reason] as const]),
      );
      setFields(Object.fromEntries(shown));
      setError(
        shown.length > 0
          ? null
          : (Object.values(others)[0] ??
              refused?.message ??
              "Could not create the task. Please try again."),
      );
    } finally {
      onBusy(false);
    }
  }

  if (created !== null) {
    const path = channelProjectsPath(channel.slug, created.project.id, "table", created.taskId);
    return (
      <div className="channel-topic-form create-task-form">
        <p id={`${id}-created`} className="create-task-done" role="status">
          Task created in {created.project.name}.
        </p>
        <div className="channel-topic-actions">
          <a
            ref={openLink}
            className="button button--primary"
            href={path}
            aria-describedby={`${id}-created`}
            onClick={(event) => {
              handleSpaLinkClick(event, path, (target) => {
                onClose();
                onNavigate(target);
              });
            }}
          >
            Open task
          </a>
          <button type="button" className="button button--ghost" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      ref={form}
      className="channel-topic-form create-task-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {projects === null ? (
        loadError === null ? (
          <LoadingNote>Loading projects…</LoadingNote>
        ) : (
          <div className="alert alert--error" role="alert">
            {loadError}{" "}
            <button type="button" className="button button--ghost" onClick={retry}>
              Try again
            </button>
          </div>
        )
      ) : (
        <>
          {projects.length > 0 ? (
            <div className="field">
              <label htmlFor={`${id}-project`}>Project</label>
              <select
                id={`${id}-project`}
                value={choice ?? NEW_PROJECT}
                aria-describedby={isFull || noMoreProjects ? `${id}-project-note` : undefined}
                onChange={(event) => setChoice(event.target.value)}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
                {noMoreProjects ? null : <option value={NEW_PROJECT}>New project…</option>}
              </select>
              {isFull ? (
                <p className="field-error" id={`${id}-project-note`} role="alert">
                  This project has {MAX_TASKS_PER_PROJECT} tasks, the most it can have. Choose
                  another one.
                </p>
              ) : noMoreProjects ? (
                <p className="field-hint" id={`${id}-project-note`}>
                  This channel has {MAX_PROJECTS_PER_CHANNEL} projects, the most it can have.
                </p>
              ) : null}
            </div>
          ) : null}
          {choice === NEW_PROJECT ? (
            <FormField
              id={`${id}-name`}
              label="New project name"
              autoCapitalize="sentences"
              maxLength={PROJECT_NAME_MAX_LENGTH}
              value={projectName}
              error={fields.name}
              onChange={edit("name", setProjectName)}
            />
          ) : null}
        </>
      )}
      <div className="field">
        <label htmlFor={`${id}-title`}>Title</label>
        <input
          id={`${id}-title`}
          name="title"
          autoComplete="off"
          maxLength={TASK_TITLE_MAX_LENGTH}
          value={title}
          aria-invalid={fields.title !== undefined ? true : undefined}
          aria-describedby={fields.title !== undefined ? `${id}-title-error` : undefined}
          onChange={(event) => edit("title", setTitle)(event.target.value)}
        />
        {fields.title !== undefined ? (
          <p className="field-error" id={`${id}-title-error`} role="alert">
            {fields.title}
          </p>
        ) : null}
      </div>
      <div className="field">
        <label htmlFor={`${id}-description`}>Description</label>
        <textarea
          id={`${id}-description`}
          rows={5}
          maxLength={TASK_DESCRIPTION_MAX_LENGTH}
          value={description}
          aria-invalid={fields.description !== undefined ? true : undefined}
          aria-describedby={
            fields.description !== undefined || draft.shortened ? `${id}-description-note` : undefined
          }
          onChange={(event) => edit("description", setDescription)(event.target.value)}
        />
        {fields.description !== undefined ? (
          <p className="field-error" id={`${id}-description-note`} role="alert">
            {fields.description}
          </p>
        ) : draft.shortened ? (
          <p className="field-hint" id={`${id}-description-note`}>
            The message is longer than {TASK_DESCRIPTION_MAX_LENGTH.toLocaleString()} characters, so
            its end is missing here.
          </p>
        ) : null}
      </div>
      <div>
        <PropertyRow icon={<UsersIcon size={16} />} name="Assignee">
          <AssigneeField
            label="Assignee"
            empty="Empty"
            current={members?.find((member) => member.id === assigneeId) ?? null}
            members={members ?? []}
            onChange={setAssigneeId}
          />
        </PropertyRow>
        <PropertyRow icon={<CalendarIcon size={16} />} name="Due">
          <DueDateField
            label="Due"
            empty="Empty"
            task={{ dueDate, status: "todo" }}
            onChange={setDueDate}
          />
        </PropertyRow>
      </div>
      {error !== null ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="channel-topic-actions">
        <span />
        <div className="channel-topic-actions-right">
          <button type="button" className="button button--ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="button button--primary"
            disabled={busy || projects === null || isFull}
          >
            {busy ? "Creating…" : "Create task"}
          </button>
        </div>
      </div>
    </form>
  );
}
