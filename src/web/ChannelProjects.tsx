import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { PROJECT_NAME_MAX_LENGTH, type Project } from "../shared/projects";
import type { ProjectViewMode } from "../shared/routes";
import { ContentList, type ContentColumn } from "./ContentList";
import { ProjectIcon, StatusIcon, TableIcon, TitleIcon, UsersIcon } from "./Icons";
import { ProjectView } from "./ProjectView";
import { channelProjectsPath, handleSpaLinkClick } from "./router";
import { PersonLabel } from "./TaskFieldControls";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import { useProjectList } from "./use-projects";

export interface ProjectsRoute {
  projectId: string | null;
  view: ProjectViewMode;
  taskId: string | null;
}

export interface ChannelProjectsProps extends AccessEndHandlers {
  /** Kept by the Channel's page, so that coming back to this section shows it at once. */
  list: LiveResourceStore<readonly Project[]>;
  channel: ChannelSummary;
  session: AuthSessionResponse;
  members: readonly MemberDirectoryEntry[] | null;
  route: ProjectsRoute;
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
}

/** The Projects section of one joined Channel: the list, or one open Project. */
export function ChannelProjects(props: ChannelProjectsProps): React.JSX.Element {
  const { channel, route, onSignedOut } = props;
  return route.projectId === null ? (
    <ProjectList {...props} />
  ) : (
    <ProjectView
      key={route.projectId}
      channel={channel}
      session={props.session}
      projectId={route.projectId}
      view={route.view}
      openTaskId={route.taskId}
      members={props.members}
      onNavigate={props.onNavigate}
      onSignedOut={onSignedOut}
      onAccessLost={props.onAccessLost}
    />
  );
}

const LIST_COLUMNS: readonly ContentColumn[] = [
  { name: "Project name", icon: <TitleIcon size={16} /> },
  { name: "Completion", icon: <StatusIcon size={16} /> },
  { name: "Tasks", icon: <TableIcon size={16} /> },
  { name: "Created by", icon: <UsersIcon size={16} /> },
];

function ProjectList({
  list: store,
  channel,
  onNavigate,
  onSignedOut,
}: ChannelProjectsProps): React.JSX.Element {
  const list = useProjectList(channel.id, store);
  return (
    <ContentList
      noun="project"
      title="Projects"
      icon={<ProjectIcon size={30} className="project-icon" />}
      columns={LIST_COLUMNS}
      items={list.projects}
      error={list.error}
      onRetry={list.retry}
      renderRow={(project) => (
        <ProjectRow
          key={project.id}
          project={project}
          href={channelProjectsPath(channel.slug, project.id)}
          onNavigate={onNavigate}
        />
      )}
      nameMaxLength={PROJECT_NAME_MAX_LENGTH}
      onCreate={async (name) => {
        const project = await list.create(name);
        onNavigate(channelProjectsPath(channel.slug, project.id));
      }}
      emptyTitle={`No projects in #${channel.slug} yet`}
      onSignedOut={onSignedOut}
    />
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
