import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & {
  size?: number;
};

function iconAttrs(size: number, props: SVGProps<SVGSVGElement>): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: "0 0 20 20",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: false,
    ...props,
  };
}

export function HashIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4.5 7.5h11M4.5 12.5h11M8.2 3.5L6.8 16.5M13.2 3.5l-1.4 13" />
    </svg>
  );
}

export function MoreIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)} strokeWidth={2.75}>
      <path d="M4.5 10h.01M10 10h.01M15.5 10h.01" />
    </svg>
  );
}

export function LockIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="4.5" y="9" width="11" height="7.5" rx="2" />
      <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
    </svg>
  );
}

export function SearchIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="9" cy="9" r="5.5" />
      <path d="M13.2 13.2L16.8 16.8" />
    </svg>
  );
}

export function HomeIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3.5 9.2L10 3.8l6.5 5.4" />
      <path d="M5.2 8.2V16a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V8.2" />
    </svg>
  );
}

export function MessageSquareIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4 5.5A2 2 0 0 1 6 3.5h8a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2H8.5L5 17v-3H6a2 2 0 0 1-2-2V5.5Z" />
    </svg>
  );
}

export function AtSignIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="3" />
      <path d="M13 10v1a2 2 0 0 0 4 0v-1a7 7 0 1 0-2.6 5.4" />
    </svg>
  );
}

export function CompassIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="6.8" />
      <path d="M12.6 7.4l-1.5 4.1-3.7 1.1 1.5-4.1 3.7-1.1Z" />
    </svg>
  );
}

export function ShieldIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M10 3.2L15.8 5.5v4.3c0 3.5-2.4 6.1-5.8 7-3.4-.9-5.8-3.5-5.8-7V5.5L10 3.2Z" />
    </svg>
  );
}

export function ComposeIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M9.5 4.5H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-4" />
      <path d="M14.3 3.7a1.5 1.5 0 0 1 2.1 2.1L10 12.2l-2.8.7.7-2.8 6.4-6.4Z" />
    </svg>
  );
}

export function PlusIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M10 4.5v11M4.5 10h11" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 14, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M5.5 7.5L10 12l4.5-4.5" />
    </svg>
  );
}

export function ChevronRightIcon({ size = 14, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M7.5 5.5L12 10l-4.5 4.5" />
    </svg>
  );
}

export function ChevronLeftIcon({ size = 14, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M12.5 5.5L8 10l4.5 4.5" />
    </svg>
  );
}

export function DownloadIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M10 3.5v9M6.5 9.2L10 12.7l3.5-3.5M4 15.8h12" />
    </svg>
  );
}

export function ExpandIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M12.5 3.5h4v4M7.5 16.5h-4v-4M16.5 3.5l-5 5M3.5 16.5l5-5" />
    </svg>
  );
}

export function UsersIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="7.8" cy="7.2" r="2.6" />
      <path d="M3.2 15.8a4.6 4.6 0 0 1 9.2 0" />
      <circle cx="13.8" cy="7.8" r="2" />
      <path d="M13.5 11.8a3.6 3.6 0 0 1 3.3 4" />
    </svg>
  );
}

export function CloseIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M5 5l10 10M15 5L5 15" />
    </svg>
  );
}

export function SmilePlusIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M16.5 10.5a6.5 6.5 0 1 1-7-6.5" />
      <path d="M7.3 11.7c.7 1 1.7 1.5 2.7 1.5s2-.5 2.7-1.5" />
      <circle cx="7.8" cy="8.5" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="8.5" r="0.7" fill="currentColor" stroke="none" />
      <path d="M14.5 3.5v4M12.5 5.5h4" />
    </svg>
  );
}

export function ReplyThreadIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4 5.5A2 2 0 0 1 6 3.5h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8.6L5 16.5v-3H6a2 2 0 0 1-2-2v-6Z" />
      <path d="M7.2 7.5h5.6M7.2 10.3h3.8" />
    </svg>
  );
}

export function PencilIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M13.6 3.9a1.8 1.8 0 0 1 2.5 2.5L7.4 15.1 3.8 16l.9-3.6 8.9-8.5Z" />
    </svg>
  );
}

export function TrashIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4.2 6h11.6M8 6V4.4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6" />
      <path d="M5.6 6l.7 9.4a1.2 1.2 0 0 0 1.2 1.1h5a1.2 1.2 0 0 0 1.2-1.1L14.4 6" />
    </svg>
  );
}

export function SendIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3.5 4.2l13 5.8-13 5.8 2.4-5.8-2.4-5.8Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function PaperclipIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M14.2 9.2l-5.6 5.6a3.2 3.2 0 1 1-4.5-4.5l6.4-6.4a2.1 2.1 0 0 1 3 3l-6.1 6.1a1 1 0 0 1-1.4-1.4l5.2-5.2" />
    </svg>
  );
}

export function BoldIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, { strokeWidth: 2.1, ...props })}>
      <path d="M6 4.5h4.4a2.6 2.6 0 0 1 0 5.2H6V4.5Zm0 5.2h5.1a2.9 2.9 0 0 1 0 5.8H6V9.7Z" />
    </svg>
  );
}

export function ItalicIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M8.5 4.5h6M5.5 15.5h6M11.5 4.5l-3 11" />
    </svg>
  );
}

export function StrikethroughIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4 10h12" />
      <path d="M13.5 6.8c-.4-1.4-1.7-2.3-3.5-2.3-2 0-3.3 1-3.3 2.4 0 .7.3 1.3.9 1.7" />
      <path d="M6.5 13.2c.5 1.4 1.8 2.3 3.6 2.3 2.1 0 3.5-1.1 3.5-2.6 0-.5-.2-1-.5-1.4" />
    </svg>
  );
}

export function LinkIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M8.4 11.6a3.5 3.5 0 0 0 5 0l2.1-2.1a3.5 3.5 0 0 0-5-5L9.3 5.7" />
      <path d="M11.6 8.4a3.5 3.5 0 0 0-5 0l-2.1 2.1a3.5 3.5 0 0 0 5 5l1.2-1.2" />
    </svg>
  );
}

export function CodeIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M7 6.5L3.5 10 7 13.5M13 6.5L16.5 10 13 13.5" />
    </svg>
  );
}

export function CodeBlockIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M7.5 8L5.8 10l1.7 2M12.5 8l1.7 2-1.7 2M10.4 7.8l-.8 4.4" />
    </svg>
  );
}

export function QuoteIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4.5 5v10M8.2 7h7.3M8.2 10h6M8.2 13h4.6" />
    </svg>
  );
}

export function SunIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="3.2" />
      <path d="M10 3v1.6M10 15.4V17M3 10h1.6M15.4 10H17M5.1 5.1l1.1 1.1M13.8 13.8l1.1 1.1M14.9 5.1l-1.1 1.1M6.2 13.8l-1.1 1.1" />
    </svg>
  );
}

export function MoonIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M15.6 12.1A6 6 0 0 1 7.9 4.4a6.2 6.2 0 1 0 7.7 7.7Z" />
    </svg>
  );
}

export function MonitorIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="9.5" rx="1.5" />
      <path d="M7.2 16.5h5.6M10 13.5v3" />
    </svg>
  );
}

export function MenuIcon({ size = 18, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
    </svg>
  );
}

export function LogOutIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M8.5 4H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" />
      <path d="M12.5 7l3 3-3 3M15.5 10H8" />
    </svg>
  );
}

export function UserIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="7.2" r="2.8" />
      <path d="M4.6 16.2a5.4 5.4 0 0 1 10.8 0" />
    </svg>
  );
}

export function MailIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4.8" width="14" height="10.4" rx="1.8" />
      <path d="M3.6 6.2l6.4 4.6 6.4-4.6" />
    </svg>
  );
}

export function SlidersIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4 6h4M11 6h5M4 10h8M15 10h1M4 14h2M9 14h7" />
      <circle cx="9.5" cy="6" r="1.5" />
      <circle cx="13.5" cy="10" r="1.5" />
      <circle cx="7.5" cy="14" r="1.5" />
    </svg>
  );
}

export function ArchiveIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="3.5" rx="1" />
      <path d="M4.5 7.5v7a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5v-7M8.2 10.5h3.6" />
    </svg>
  );
}

export function BookmarkIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M5.5 3.5h9v13L10 13l-4.5 3.5v-13Z" />
    </svg>
  );
}

export function PinIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M12.2 3.3l4.5 4.5-1.5 1.5-1.1-.4-3.1 3.1.4 1.6-1.3 1.3-3-3-3.6 3.6-.7-.7 3.6-3.6-3-3 1.3-1.3 1.6.4 3.1-3.1-.4-1.1 1.5-1.5Z" />
    </svg>
  );
}

export function BellIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M14.8 13.5H5.2c.8-.9 1.3-2 1.3-3.5V8.6a3.5 3.5 0 0 1 7 0V10c0 1.5.5 2.6 1.3 3.5Z" />
      <path d="M8.5 15.8a1.8 1.8 0 0 0 3 0" />
    </svg>
  );
}

export function PollIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="3" width="14" height="14" rx="2.5" />
      <path d="M7 13.5v-3M10 13.5v-7M13 13.5v-5" />
    </svg>
  );
}

export function MicrophoneIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="7.5" y="3" width="5" height="8.5" rx="2.5" />
      <path d="M4.8 9.8a5.2 5.2 0 0 0 10.4 0M10 15v2.2" />
    </svg>
  );
}

export function PlayIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M7 4.5l8.5 5.5L7 15.5Z" fill="currentColor" />
    </svg>
  );
}

export function PauseIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M7 5v10M13 5v10" strokeWidth={2.75} />
    </svg>
  );
}

export function ClockIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.3V10l2.5 1.6" />
    </svg>
  );
}

/** `filled` for something that is a Favorite. */
export function StarIcon({
  size = 15,
  filled = false,
  ...props
}: IconProps & { filled?: boolean }): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path
        fill={filled ? "currentColor" : "none"}
        d="M10 3l2.2 4.5 4.9.7-3.6 3.4.9 4.9L10 14.2l-4.4 2.3.9-4.9L2.9 8.2l4.9-.7z"
      />
    </svg>
  );
}

export function BellOffIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M7.3 5.5a3.5 3.5 0 0 1 6.2 2.3V10c0 1.1.3 2 .8 2.8" />
      <path d="M12.2 13.5H5.2c.8-.9 1.3-2 1.3-3.5V8.6c0-.4.1-.8.2-1.2" />
      <path d="M8.5 15.8a1.8 1.8 0 0 0 3 0" />
      <path d="M3.8 3.8l12.4 12.4" />
    </svg>
  );
}

export function CheckIcon({ size = 14, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4.5 10.5l3.6 3.5 7.4-8" />
    </svg>
  );
}

export function CopyIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="7" y="7" width="9" height="9" rx="1.8" />
      <path d="M13 7V5.8A1.8 1.8 0 0 0 11.2 4H5.8A1.8 1.8 0 0 0 4 5.8v5.4A1.8 1.8 0 0 0 5.8 13H7" />
    </svg>
  );
}

export function ExternalLinkIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M11.5 4h4.5v4.5M16 4l-6.5 6.5M14 11.5v3.2A1.3 1.3 0 0 1 12.7 16H5.3A1.3 1.3 0 0 1 4 14.7V7.3A1.3 1.3 0 0 1 5.3 6h3.2" />
    </svg>
  );
}

export function TableIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="12" rx="1.8" />
      <path d="M3 8h14M3 12h14M8.5 8v8" />
    </svg>
  );
}

export function BoardIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="12" rx="1.8" />
      <path d="M7.7 4v12M12.3 4v12" />
    </svg>
  );
}

export function ChartIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M4.5 16.5v-6M10 16.5v-13M15.5 16.5v-9" strokeWidth={2.75} />
    </svg>
  );
}

export function BarChartIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3.5 4.5h9M3.5 10h13M3.5 15.5h6" strokeWidth={2.75} />
    </svg>
  );
}

export function DonutChartIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="7" />
      <circle cx="10" cy="10" r="3" />
      <path d="M10 3v4M12.6 11.5l3.4 2" />
    </svg>
  );
}

export function LineChartIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3 14.5l4.5-5 3.5 3 6-7.5" />
    </svg>
  );
}

export function TitleIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M2.5 15L6.3 5l3.8 10M3.8 11.7h5" />
      <circle cx="14.3" cy="12.4" r="2.6" />
      <path d="M16.9 9.8V15" />
    </svg>
  );
}

export function StatusIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M10 3v3M10 14v3M3 10h3M14 10h3M5 5l2.1 2.1M12.9 12.9L15 15M15 5l-2.1 2.1M7.1 12.9L5 15" />
    </svg>
  );
}

export function CalendarIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3.5" y="4.5" width="13" height="12" rx="1.8" />
      <path d="M3.5 8.5h13M7 3v3M13 3v3" />
    </svg>
  );
}

export function PriorityIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M5 10l5-5 5 5M5 15l5-5 5 5" />
    </svg>
  );
}

export function ProjectIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <circle cx="10" cy="10" r="7" />
      <circle cx="10" cy="10" r="3.6" />
      <circle cx="10" cy="10" r="0.6" fill="currentColor" />
    </svg>
  );
}

export function WhiteboardIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M10 3l3.2 5.4H6.8z" />
      <rect x="3" y="11.2" width="5.6" height="5.6" rx="1" />
      <circle cx="14.2" cy="14" r="2.9" />
    </svg>
  );
}

export function NoteIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M5.2 3h6.6L15.5 6.7v9.1a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 15.8V4.2A1.2 1.2 0 0 1 5.2 3z" />
      <path d="M7 9.2h5.5M7 12.4h5.5" />
    </svg>
  );
}

export function BulletListIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M8 5h9M8 10h9M8 15h9" />
      <path d="M3.5 5h.01M3.5 10h.01M3.5 15h.01" strokeWidth={2.75} />
    </svg>
  );
}

export function NumberListIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M9 5h8M9 10h8M9 15h8" />
      <path d="M2.8 4.2L4.2 3.4V8M2.6 12.6c.6-1 2.4-.7 2.2.6-.1.8-1.3 1.5-2.2 2.6h2.4" strokeWidth={1.4} />
    </svg>
  );
}

export function TodoListIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="3" width="14" height="14" rx="3" />
      <path d="M6.6 10.2l2.4 2.4 4.6-5" />
    </svg>
  );
}

export function IndentIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3 4h14M10 8h7M10 12h7M3 16h14M3.5 7.5L6 10l-2.5 2.5" />
    </svg>
  );
}

export function OutdentIcon({ size = 15, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <path d="M3 4h14M10 8h7M10 12h7M3 16h14M6 7.5L3.5 10 6 12.5" />
    </svg>
  );
}

export function SidePeekIcon({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg {...iconAttrs(size, props)}>
      <rect x="3" y="4" width="14" height="12" rx="1.8" />
      <path d="M11 4v12" />
    </svg>
  );
}
