import { useCallback, useEffect, useState } from "react";

import type { BackupStatusResponse } from "../shared/api";
import { attemptedInLatestRun, savedInLatestRun, type BackupStatus, type TargetStatus } from "../shared/backup-status";
import { ApiRequestError, fetchBackupStatus } from "./api";
import { FAILURE_WORDS, backupNotices, destinationIds, formatAge, formatBackupSize, savedThenFailedWords } from "./backup-status-view";
import { usePageActivity } from "./use-read-marker";

interface BackupStatusSectionProps {
  onSignedOut: () => void;
  onForbidden: () => void;
}

type Load =
  | { phase: "loading" }
  | { phase: "failed"; message: string }
  /** `loadedAt` is performance.now(), which a change of this device's clock does not move. `refreshFailure` is why the last refetch gave nothing newer. */
  | { phase: "loaded"; data: BackupStatusResponse; loadedAt: number; refreshFailure: string | null };

/** A backup runs once a day; this is how long an open page can go without seeing a new report. */
const REFRESH_INTERVAL_MS = 5 * 60_000;
const AGE_TICK_MS = 30_000;

/** A time as its age and, for touch and for the keyboard as much as for a mouse, the exact time beside it. */
function When({ iso, now }: { iso: string; now: string }): React.JSX.Element {
  return (
    <time dateTime={iso}>
      {formatAge(iso, now)} <span className="backup-exact">({new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })})</span>
    </time>
  );
}

function Fact({ term, children }: { term: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function OutcomeBadge({ status, target }: { status: BackupStatus; target: TargetStatus }): React.JSX.Element {
  if (!attemptedInLatestRun(status, target)) {
    return <span className="status-badge status-badge--pending">Not attempted in latest run</span>;
  }
  return target.lastOutcome === "ok" ? (
    <span className="status-badge status-badge--active">Succeeded</span>
  ) : (
    <span className="status-badge status-badge--failed">Failed</span>
  );
}

function TargetCard({
  name,
  status,
  target,
  now,
  sizeTerm,
  drillId,
}: {
  name: string;
  status: BackupStatus;
  target: TargetStatus | undefined;
  now: string;
  sizeTerm: string;
  /** The destination's ID; null for the local snapshot, which has no drill and no verification. */
  drillId: string | null;
}): React.JSX.Element {
  const headingId = drillId === null ? "backup-local-heading" : `backup-destination-${drillId}-heading`;
  const destination = drillId === null ? undefined : status.destinations[drillId];
  const drill = drillId === null ? undefined : status.drills?.[drillId];
  const saved = drillId === null ? status.local.savedSnapshot : null;
  const savedNow = drillId === null ? savedInLatestRun(status.local) : null;
  return (
    <section className="backup-target" aria-labelledby={headingId}>
      <div className="backup-target-head">
        <h4 id={headingId}>{name}</h4>
        {target === undefined ? null : <OutcomeBadge status={status} target={target} />}
      </div>
      {target?.lastOutcome === "failed" ? (
        <p className="backup-problem">
          {savedNow === null
            ? FAILURE_WORDS[target.failureCode]
            : `Snapshot ${savedNow.snapshotId} was saved, but a later step failed. ${savedThenFailedWords(target.failureCode)}`}
        </p>
      ) : null}
      {drill?.lastOutcome === "failed" ? <p className="backup-problem">Restore test: {FAILURE_WORDS[drill.failureCode]}</p> : null}
      <dl className="invite-facts">
        {target === undefined ? (
          <Fact term="Last success">No upload recorded</Fact>
        ) : (
          <>
            <Fact term="Last success">
              {target.lastSuccessAt === null ? (
                "Never"
              ) : (
                <>
                  <When iso={target.lastSuccessAt} now={now} />
                  {target.snapshotId === null ? null : <span className="backup-snapshot">{target.snapshotId}</span>}
                </>
              )}
            </Fact>
            <Fact term={sizeTerm}>{target.bytes === null ? "Unknown" : formatBackupSize(target.bytes)}</Fact>
            {saved === null ? null : (
              <Fact term="Saved since, by a run that then failed">
                <When iso={saved.savedAt} now={now} />
                <span className="backup-snapshot">
                  {saved.snapshotId}, {formatBackupSize(saved.bytes)}
                </span>
              </Fact>
            )}
            <Fact term="Last attempt">
              {target.lastOutcome === "ok" ? "Succeeded " : "Failed "}
              <When iso={target.lastAttemptAt} now={now} />
            </Fact>
          </>
        )}
        {destination === undefined ? null : (
          <Fact term="Last verified">{destination.lastVerifiedAt === null ? "Never" : <When iso={destination.lastVerifiedAt} now={now} />}</Fact>
        )}
        {drill === undefined ? null : (
          <Fact term="Restore test">
            {drill.lastOutcome === "ok" ? "Passed " : "Failed "}
            <When iso={drill.lastRunAt} now={now} />
          </Fact>
        )}
      </dl>
    </section>
  );
}

/** The Admin Workspace page's "Backups" section: what the host's backup script last reported. */
export function BackupStatusSection({ onSignedOut, onForbidden }: BackupStatusSectionProps): React.JSX.Element {
  const [load, setLoad] = useState<Load>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const { visible, activityTick } = usePageActivity();

  const fail = useCallback(
    (error: unknown) => {
      if (error instanceof ApiRequestError && error.status === 401) {
        onSignedOut();
        return;
      }
      const forbidden = error instanceof ApiRequestError && error.status === 403;
      if (forbidden) {
        onForbidden();
      }
      const message = error instanceof ApiRequestError ? error.message : "Could not load the backup status.";
      setLoad((current) => (current.phase === "loaded" && !forbidden ? { ...current, refreshFailure: message } : { phase: "failed", message }));
    },
    [onSignedOut, onForbidden],
  );

  useEffect(() => {
    const controller = new AbortController();
    // A refetch leaves what is on the page, the failure and its Retry button included, until it has an answer.
    fetchBackupStatus(controller.signal).then(
      (data) => setLoad({ phase: "loaded", data, loadedAt: performance.now(), refreshFailure: null }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          fail(error);
        }
      },
    );
    return () => controller.abort();
    // Loaded per visit, on Retry, on the interval, and on a return to the page; a parent's new callbacks must not load it again.
  }, [attempt, activityTick]);

  const retry = () => {
    setLoad({ phase: "loading" });
    setAttempt((value) => value + 1);
  };

  useEffect(() => {
    if (!visible) {
      return;
    }
    const timer = setInterval(() => setAttempt((value) => value + 1), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [visible]);

  return (
    <section className="admin-section" aria-labelledby="backups-heading">
      <h3 id="backups-heading">Backups</h3>
      {load.phase === "loading" ? (
        <p className="muted" role="status">
          Loading backup status…
        </p>
      ) : null}
      {load.phase === "failed" ? (
        <>
          <div className="alert alert--error" role="alert">
            {load.message}
          </div>
          <div className="form-actions">
            <button className="button" type="button" onClick={retry}>
              Retry
            </button>
          </div>
        </>
      ) : null}
      {load.phase === "loaded" ? <Report data={load.data} loadedAt={load.loadedAt} refreshFailure={load.refreshFailure} /> : null}
    </section>
  );
}

/** The server's time now: what it said when the report was loaded, plus the time since. */
function useServerNow(serverTime: string, loadedAt: number): string {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), AGE_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return new Date(Date.parse(serverTime) + (performance.now() - loadedAt)).toISOString();
}

function Report({ data, loadedAt, refreshFailure }: { data: BackupStatusResponse; loadedAt: number; refreshFailure: string | null }): React.JSX.Element {
  const { report } = data;
  const now = useServerNow(data.now, loadedAt);
  const refreshNote =
    refreshFailure === null ? null : (
      <p className="muted" role="status">
        {report === null ? "This could not be checked again, so a report may have arrived since." : "This report could not be refreshed, so a newer one may exist."} {refreshFailure}
      </p>
    );
  if (report === null) {
    return (
      <>
        <p>
          <strong>No backup has reported yet.</strong>
        </p>
        <p className="muted">
          Whoever runs the server sets this up: the backup script needs a status token. The deployment guide describes it under
          “Backup status for Admins”.
        </p>
        {refreshNote}
      </>
    );
  }
  const { status } = report;
  return (
    <>
      <ul className="backup-notices">
        {backupNotices(status, now).map((notice) => (
          <li key={`${notice.title} ${notice.detail}`} className={`alert alert--${notice.tone}`}>
            <strong>{notice.title}</strong> {notice.detail}
          </li>
        ))}
      </ul>
      <p className="muted">
        Reported by the server <When iso={report.receivedAt} now={now} />.
      </p>
      {refreshNote}
      <TargetCard name="On this server" status={status} target={status.local} now={now} sizeTerm="Size" drillId={null} />
      {destinationIds(status).map((id) => (
        <TargetCard
          key={id}
          name={`Destination ${id}`}
          status={status}
          target={status.destinations[id]}
          now={now}
          sizeTerm="Added by last upload"
          drillId={id}
        />
      ))}
    </>
  );
}
