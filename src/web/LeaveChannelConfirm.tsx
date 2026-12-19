interface LeaveChannelConfirmProps {
  slug: string;
  leaving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Inline confirmation before leaving a private Channel, which only a current
 * member can undo by adding you back. It reuses the message Delete
 * confirmation's look. Public Channels never show it; rejoining is one click.
 */
export function LeaveChannelConfirm({
  slug,
  leaving,
  onConfirm,
  onCancel,
}: LeaveChannelConfirmProps): React.JSX.Element {
  return (
    <div
      className="message-delete-confirm leave-channel-confirm"
      role="group"
      aria-label="Confirm leave channel"
    >
      <span className="message-delete-question">
        Leave private #{slug}? Someone will need to add you back.
      </span>
      <button
        className="message-action message-action--danger"
        type="button"
        disabled={leaving}
        onClick={onConfirm}
      >
        {leaving ? "Leaving…" : "Confirm leave"}
      </button>
      <button className="message-action" type="button" disabled={leaving} onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
