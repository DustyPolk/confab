import { useEffect, useState } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { PROJECT_NAME_MAX_LENGTH, type Project } from "../shared/projects";
import type { ProjectViewMode } from "../shared/routes";
import { ApiRequestError, fetchChannelMembers } from "./api";
import { ProjectView } from "./ProjectView";
import { useRealtime } from "./realtime";
import { channelProjectsPath, handleSpaLinkClick } from "./router";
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

function progressLabel(project: Project): string {
  return project.taskCount === 0
    ? "No tasks yet"
    : `${project.doneTaskCount} of ${project.taskCount} done`;
}

function ProjectList({
  channel,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: ChannelProjectsProps): React.JSX.Element {
  const list = useProjectList(channel.id, { onSignedOut, onAccessLost });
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

  return (
    <section className="projects" aria-labelledby="projects-heading" data-testid="project-list">
      <div className="projects-inner">
        <h3 id="projects-heading" className="projects-title">
          Projects
        </h3>
        <form
          className="project-create"
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate();
          }}
        >
          <div className="field">
            <label className="sr-only" htmlFor="new-project-name">
              New project name
            </label>
            <input
              id="new-project-name"
              value={name}
              maxLength={PROJECT_NAME_MAX_LENGTH}
              placeholder="New project name"
              autoComplete="off"
              aria-invalid={createError !== null ? true : undefined}
              aria-describedby={createError !== null ? "new-project-error" : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setCreateError(null);
              }}
            />
          </div>
          <button type="submit" className="button button--primary" disabled={creating}>
            {creating ? "Creating…" : "Create project"}
          </button>
        </form>
        {createError !== null ? (
          <p id="new-project-error" className="field-error" role="alert">
            {createError}
          </p>
        ) : null}

        {list.error !== null ? (
          <div className="projects-state">
            <div className="alert alert--error" role="alert">
              {list.error}
            </div>
            <button type="button" className="button button--ghost" onClick={list.retry}>
              Try again
            </button>
          </div>
        ) : list.projects === null ? (
          <p className="muted" role="status">
            Loading projects…
          </p>
        ) : list.projects.length === 0 ? (
          <div className="projects-state">
            <p className="empty-title">No projects in #{channel.slug} yet</p>
            <p className="muted">
              Create one to track tasks here. Everyone in this channel can see and edit it.
            </p>
          </div>
        ) : (
          <ul className="project-rows">
            {list.projects.map((project) => {
              const href = channelProjectsPath(channel.slug, project.id);
              return (
                <li key={project.id}>
                  <a
                    className="project-row"
                    href={href}
                    onClick={(event) => handleSpaLinkClick(event, href, onNavigate)}
                  >
                    <span className="project-row-name">{project.name}</span>
                    <progress
                      className="project-progress"
                      aria-hidden="true"
                      value={project.doneTaskCount}
                      max={Math.max(project.taskCount, 1)}
                    />
                    <span className="project-row-count">{progressLabel(project)}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
