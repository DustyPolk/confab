import { useRef, useState, type ReactNode } from "react";

import { ApiRequestError } from "./api";
import { useIsArchived } from "./archived";
import type { ContentNoun } from "./ContentHeading";
import { PlusIcon } from "./Icons";

export interface ContentColumn {
  name: string;
  icon: ReactNode;
}

export interface ContentListProps<T> {
  noun: ContentNoun;
  title: string;
  icon: ReactNode;
  columns: readonly ContentColumn[];
  /** Null while loading. */
  items: readonly T[] | null;
  error: string | null;
  onRetry: () => void;
  renderRow: (item: T) => ReactNode;
  nameMaxLength: number;
  onCreate: (name: string) => Promise<void>;
  emptyTitle: string;
  onSignedOut: () => void;
}

/** A Channel's Projects, Whiteboards, or Notes as a table, with a row that adds one. */
export function ContentList<T>({
  noun,
  title,
  icon,
  columns,
  items,
  error,
  onRetry,
  renderRow,
  nameMaxLength,
  onCreate,
  emptyTitle,
  onSignedOut,
}: ContentListProps<T>): React.JSX.Element {
  const archived = useIsArchived();
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  async function handleCreate(): Promise<void> {
    if (creating) {
      return;
    }
    if (name.trim().length === 0) {
      setCreateError(`Enter a ${noun} name.`);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      await onCreate(name);
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setCreateError(
        caught instanceof ApiRequestError
          ? (caught.fields?.name ?? caught.message)
          : `Could not create the ${noun}. Please try again.`,
      );
      setCreating(false);
    }
  }

  return (
    <section
      className="projects projects--open"
      aria-labelledby="content-list-heading"
      data-testid={`${noun}-list`}
    >
      <div className="project-head">
        <div className="project-heading">
          {icon}
          <h3 id="content-list-heading" className="projects-title">
            {title}
          </h3>
        </div>
        {archived ? null : (
          <button
            type="button"
            className="button button--primary project-new"
            onClick={() => nameField.current?.focus()}
          >
            New
          </button>
        )}
      </div>
      {error !== null ? (
        <div className="projects-state">
          <div className="alert alert--error" role="alert">
            {error}
          </div>
          <button type="button" className="button button--ghost" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : items === null ? (
        <p className="muted projects-loading" role="status">
          Loading {noun}s…
        </p>
      ) : (
        <div className="task-table-scroll">
          <table className="task-table project-table">
            <thead>
              <tr>
                {columns.map(({ name: column, icon }) => (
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
              {items.map(renderRow)}
            </tbody>
            {archived ? null : (
              <tfoot>
                <tr>
                  <td colSpan={columns.length}>
                    <form
                      className="task-add"
                      // The plus sign and the empty space beside the field look tappable too.
                      onClick={(event) => {
                        if (!(event.target instanceof HTMLButtonElement)) {
                          nameField.current?.focus();
                        }
                      }}
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleCreate();
                      }}
                    >
                      <PlusIcon size={16} />
                      <input
                        ref={nameField}
                        aria-label={`New ${noun} name`}
                        value={name}
                        maxLength={nameMaxLength}
                        placeholder={`New ${noun}`}
                        autoComplete="off"
                        enterKeyHint="done"
                        readOnly={creating}
                        aria-invalid={createError !== null ? true : undefined}
                        aria-describedby={createError !== null ? "new-item-error" : undefined}
                        onChange={(event) => {
                          setName(event.target.value);
                          setCreateError(null);
                        }}
                      />
                      {name.trim() === "" ? null : (
                        <button type="submit" className="task-add-submit" disabled={creating}>
                          Create
                        </button>
                      )}
                    </form>
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
          {createError !== null ? (
            <p id="new-item-error" className="field-error" role="alert">
              {createError}
            </p>
          ) : null}
          {items.length === 0 ? (
            <div className="projects-state">
              <p className="empty-title">{emptyTitle}</p>
              {archived ? null : (
                <>
                  <p className="muted">Everyone in this channel can see and edit it.</p>
                  <button
                    type="button"
                    className="button button--primary"
                    onClick={() => nameField.current?.focus()}
                  >
                    New {noun}
                  </button>
                </>
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
