import {
  ArchiveIcon,
  AtSignIcon,
  BellIcon,
  BellOffIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalLinkIcon,
  LinkIcon,
  LogOutIcon,
  MessageSquareIcon,
  PencilIcon,
  PinIcon,
  BookmarkIcon,
  ProjectIcon,
  ReplyThreadIcon,
  ShieldIcon,
  SmilePlusIcon,
  StarIcon,
  TrashIcon,
  UserIcon,
  UsersIcon,
} from "../Icons";
import type { IconName } from "./types";

const ICONS: Record<IconName, (props: { size: number }) => React.JSX.Element> = {
  archive: ArchiveIcon,
  "at-sign": AtSignIcon,
  bell: BellIcon,
  "bell-off": BellOffIcon,
  check: CheckIcon,
  copy: CopyIcon,
  download: DownloadIcon,
  expand: ExpandIcon,
  "external-link": ExternalLinkIcon,
  link: LinkIcon,
  "log-out": LogOutIcon,
  message: MessageSquareIcon,
  pencil: PencilIcon,
  pin: PinIcon,
  bookmark: BookmarkIcon,
  project: ProjectIcon,
  reply: ReplyThreadIcon,
  shield: ShieldIcon,
  "smile-plus": SmilePlusIcon,
  star: StarIcon,
  trash: TrashIcon,
  user: UserIcon,
  users: UsersIcon,
};

export function MenuIcon({ name }: { name: IconName }): React.JSX.Element {
  const Icon = ICONS[name];
  return <Icon size={15} />;
}
