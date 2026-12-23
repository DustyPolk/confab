import { useState } from "react";

import { useArchivedChannel } from "./archived";
import { useConnection } from "./connection";
import { ArchiveIcon } from "./Icons";

/** Says that the Channel is read-only, and lets any member bring it back. */
export function ArchivedNotice(): React.JSX.Element | null {
  const archived = useArchivedChannel();
  const { serverReached } = useConnection();
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (archived === null) {
    return null;
  }
  return (
    <div className="archived-notice" role="note" data-testid="archived-notice">
      <ArchiveIcon size={16} />
      <p>
        {error ?? "This Channel is archived. You can read it, but nobody can change it."}
      </p>
      <button
        type="button"
        className="button button--ghost"
        disabled={restoring || !serverReached}
        onClick={() => {
          setRestoring(true);
          setError(null);
          void archived.restore().then((failure) => {
            setError(failure);
            setRestoring(false);
          });
        }}
      >
        {restoring ? "Restoring…" : "Restore"}
      </button>
    </div>
  );
}
