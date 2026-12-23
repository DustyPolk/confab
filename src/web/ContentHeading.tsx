import { useState, type ReactNode } from "react";

import { useIsArchived } from "./archived";
import { useContextMenuController } from "./context-menu/ContextMenuProvider";
import { ChevronDownIcon, PencilIcon, TrashIcon } from "./Icons";
import { usePhoneLayout } from "./phone-layout";

export type ContentNoun = "project" | "whiteboard" | "note";

const NAME_LABELS: Record<ContentNoun, string> = {
  project: "Project name",
  whiteboard: "Whiteboard name",
  note: "Note name",
};

/** The name of an open Project, Whiteboard, or Note, with renaming and deleting in place. */
export function ContentHeading({
  noun,
  icon,
  name,
  maxLength,
  loses,
  canDelete: mayDelete,
  onRename: rename,
  onDelete,
}: {
  noun: ContentNoun;
  icon: ReactNode;
  name: string;
  maxLength: number;
  /** What else goes when it is deleted, for example "its 3 tasks". */
  loses: string | null;
  canDelete: boolean;
  /** Left out when the name is edited elsewhere. */
  onRename?: (name: string) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
}): React.JSX.Element {
  const archived = useIsArchived();
  const canDelete = mayDelete && !archived;
  const onRename = archived ? undefined : rename;
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const menu = useContextMenuController();
  const isPhone = usePhoneLayout();

  async function run(work: () => Promise<boolean>, done: () => void): Promise<void> {
    setBusy(true);
    if (await work()) {
      done();
    }
    setBusy(false);
  }

  if (draft !== null && onRename !== undefined) {
    return (
      <form
        className="project-heading"
        onSubmit={(event) => {
          event.preventDefault();
          event.currentTarget.querySelector("input")?.blur();
        }}
      >
        {icon}
        <input
          className="projects-title project-title-input"
          aria-label={NAME_LABELS[noun]}
          autoFocus
          disabled={busy}
          value={draft}
          maxLength={maxLength}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            const next = draft.trim();
            if (next === "" || next === name) {
              setDraft(null);
            } else if (!busy) {
              void run(() => onRename(next), () => setDraft(null));
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setDraft(null);
            }
          }}
        />
      </form>
    );
  }
  if (confirming && canDelete) {
    return (
      <div className="project-heading" role="group" aria-label={`Confirm ${noun} deletion`}>
        <p className="project-confirm">
          Delete “{name}”{loses === null ? "" : ` and ${loses}`}? This cannot be undone.
        </p>
        <button
          type="button"
          className="button button--danger"
          disabled={busy}
          onClick={() => {
            void run(onDelete, () => undefined);
          }}
        >
          Delete {noun}
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={busy}
          onClick={() => setConfirming(false)}
        >
          Cancel
        </button>
      </div>
    );
  }
  if (isPhone && (canDelete || onRename !== undefined)) {
    return (
      <div className="project-heading">
        <h3 id="content-heading" className="projects-title">
          <button
            type="button"
            className="content-menu-button"
            aria-haspopup="menu"
            onClick={(event) => {
              const { left, bottom } = event.currentTarget.getBoundingClientRect();
              menu.open({
                x: left,
                y: bottom,
                origin: "pointer",
                // Renaming moves the focus to its own field.
                restoreFocusTo: null,
                items: [
                  ...(onRename !== undefined
                    ? [
                        {
                          kind: "action" as const,
                          id: "rename",
                          label: `Rename ${noun}`,
                          icon: "pencil" as const,
                          onSelect: () => setDraft(name),
                        },
                      ]
                    : []),
                  ...(canDelete
                    ? [
                        {
                          kind: "action" as const,
                          id: "delete",
                          label: `Delete ${noun}`,
                          icon: "trash" as const,
                          danger: true,
                          onSelect: () => setConfirming(true),
                        },
                      ]
                    : []),
                ],
              });
            }}
          >
            <span>{name}</span>
            <ChevronDownIcon />
          </button>
        </h3>
      </div>
    );
  }
  return (
    <div className="project-heading">
      {icon}
      <h3
        id="content-heading"
        className="projects-title"
        onClick={onRename === undefined ? undefined : () => setDraft(name)}
      >
        {name}
      </h3>
      {onRename === undefined ? null : (
        <button
          type="button"
          className="button--icon"
          aria-label={`Rename ${noun}`}
          title={`Rename ${noun}`}
          onClick={() => setDraft(name)}
        >
          <PencilIcon size={15} />
        </button>
      )}
      {canDelete ? (
        <button
          type="button"
          className="button--icon"
          aria-label={`Delete ${noun}`}
          title={`Delete ${noun}`}
          onClick={() => setConfirming(true)}
        >
          <TrashIcon size={15} />
        </button>
      ) : null}
    </div>
  );
}
