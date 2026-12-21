import { useEffect, useRef, useState, type ReactNode } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { PROJECT_NAME_MAX_LENGTH, type Project } from "../shared/projects";
import type { ProjectViewMode } from "../shared/routes";
import { ApiRequestError, fetchChannelMembers } from "./api";
import { PlusIcon, ProjectIcon, StatusIcon, TableIcon, TitleIcon, UsersIcon } from "./Icons";
import { ProjectView } from "./ProjectView";
import { useRealtime } from "./realtime";
import { channelProjectsPath, handleSpaLinkClick } from "./router";
import { PersonLabel } from "./TaskFieldControls";
import { useProjectList, type ProjectScreenHandlers } from "./use-projects";

export interface ProjectsRoute {
  projectId: string | null;
  view: ProjectViewMode;
}

export interface ChannelProjectsProps extends ProjectScreenHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  route: ProjectsRoute;
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
}

/** The Projects section of one joined Channel: the list, or one open Project. */
export function ChannelProjects(props: ChannelProjectsProps): React.JSX.Element {
  const { channel, route, onSignedOut } = props;
  const { reconnectCount } = useRealtime();
  const [members, setMembers] = useState<MemberDirectoryEntry[]>([]);

  // The people a Task can be assigned to. Refreshed on opening another Project.
  useEffect(() => {
    const controller = new AbortController();
    fetchChannelMembers(channel.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setMembers(result.members);
        }
      })
      .catch((caught: unknown) => {
        if (
          !controller.signal.aborted &&
          caught instanceof ApiRequestError &&
          caught.status === 401
        ) {
          onSignedOut();
        }
      });
    return () => controller.abort();
  }, [channel.id, route.projectId, reconnectCount, onSignedOut]);

  return route.projectId === null ? (
    <ProjectList {...props} />
  ) : (
    <ProjectView
      key={route.projectId}
      channel={channel}
      session={props.session}
      projectId={route.projectId}
      view={route.view}
      members={members}
      onNavigate={props.onNavigate}
      onSignedOut={onSignedOut}
      onAccessLost={props.onAccessLost}
    />
  );
}

const LIST_COLUMNS: ReadonlyArray<{ name: string; icon: ReactNode }> = [
  { name: "Project name", icon: <TitleIcon size={16} /> },
  { name: "Completion", icon: <StatusIcon size={16} /> },
  { name: "Tasks", icon: <TableIcon size={16} /> },
  { name: "Created by", icon: <UsersIcon size={16} /> },
];

function ProjectList({
  channel,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: ChannelProjectsProps): React.JSX.Element {
  const list = useProjectList(channel.id, { onSignedOut, onAccessLost });
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  async function handleCreate(): Promise<void> {
    if (creating) {
      return;
    }
    if (name.trim().length === 0) {
      setCreateError("Enter a project name.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const project = await list.create(name);
      onNavigate(channelProjectsPath(channel.slug, project.id));
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setCreateError(
        caught instanceof ApiRequestError
          ? (caught.fields?.name ?? caught.message)
          : "Could not create the project. Please try again.",
      );
      setCreating(false);
    }
  }

  const { projects } = list;
  return (
    <section
      className="projects projects--open"
      aria-labelledby="projects-heading"
      data-testid="project-list"
    >
      <div className="project-head">
        <div className="project-heading">
          <ProjectIcon size={30} className="project-icon" />
          <h3 id="projects-heading" className="projects-title">
            Projects
          </h3>
        </div>
        <button
          type="button"
          className="button button--primary project-new"
          onClick={() => nameField.current?.focus()}
        >
          New
        </button>
      </div>
      {list.error !== null ? (
        <div className="projects-state">
          <div className="alert alert--error" role="alert">
            {list.error}
          </div>
          <button type="button" className="button button--ghost" onClick={list.retry}>
            Try again
          </button>
        </div>
      ) : projects === null ? (
        <p className="muted" role="status">
          Loading projects…
        </p>
      ) : (
        <div className="task-table-scroll">
          <table className="task-table project-table">
            <thead>
              <tr>
                {LIST_COLUMNS.map(({ name: column, icon }) => (
                  <th key={column} scope="col">
                    <span className="column-name">
                      {icon}
                      {column}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {projects.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  href={channelProjectsPath(channel.slug, project.id)}
                  onNavigate={onNavigate}
                />
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={LIST_COLUMNS.length}>
                  <form
                    className="task-add"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleCreate();
                    }}
                  >
                    <PlusIcon size={16} />
                    <input
                      ref={nameField}
                      aria-label="New project name"
                      value={name}
                      maxLength={PROJECT_NAME_MAX_LENGTH}
                      placeholder="New project"
                      autoComplete="off"
                      enterKeyHint="done"
                      readOnly={creating}
                      aria-invalid={createError !== null ? true : undefined}
                      aria-describedby={createError !== null ? "new-project-error" : undefined}
                      onChange={(event) => {
                        setName(event.target.value);
                        setCreateError(null);
                      }}
                    />
                  </form>
                </td>
              </tr>
            </tfoot>
          </table>
          {createError !== null ? (
            <p id="new-project-error" className="field-error" role="alert">
              {createError}
            </p>
          ) : null}
          {projects.length === 0 ? (
            <div className="projects-state">
              <p className="empty-title">No projects in #{channel.slug} yet</p>
              <p className="muted">
                Name one above and press Enter. Everyone in this channel can see and edit it.
              </p>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function ProjectRow({
  project,
  href,
  onNavigate,
}: {
  project: Project;
  href: string;
  onNavigate: ChannelProjectsProps["onNavigate"];
}): React.JSX.Element {
  const { taskCount, doneTaskCount } = project;
  const percent = taskCount === 0 ? 0 : Math.floor((doneTaskCount / taskCount) * 100);
  return (
    <tr>
      <th scope="row">
        <a
          className="task-name"
          href={href}
          onClick={(event) => handleSpaLinkClick(event, href, onNavigate)}
        >
          <ProjectIcon size={16} className="project-row-icon" />
          <span className="task-name-text">{project.name}</span>
        </a>
      </th>
      <td>
        <span className="property project-completion">
          {percent}%
          <progress aria-hidden="true" value={doneTaskCount} max={Math.max(taskCount, 1)} />
        </span>
      </td>
      <td>
        <span className="property">
          {taskCount === 0 ? "No tasks yet" : `${doneTaskCount} of ${taskCount} done`}
        </span>
      </td>
      <td>
        <span className="property">
          <PersonLabel person={project.createdBy} />
        </span>
      </td>
    </tr>
  );
}
