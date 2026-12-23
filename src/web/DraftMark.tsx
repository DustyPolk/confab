import { useSyncExternalStore } from "react";

import { useDrafts } from "./drafts-context";
import { PencilIcon } from "./Icons";

/** The pencil in the sidebar next to a Conversation with a Draft. Only this renders when one comes or goes. */
export function DraftMark({ conversationId }: { conversationId: string }): React.JSX.Element | null {
  const drafts = useDrafts();
  const hasDraft = useSyncExternalStore(drafts.subscribe, () => drafts.has(conversationId));
  return hasDraft ? (
    <span className="sidebar-draft-icon" role="img" aria-label="Draft" title="Draft">
      <PencilIcon size={13} />
    </span>
  ) : null;
}
