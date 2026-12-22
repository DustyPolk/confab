// What a command that reads from one backup destination does around the fetch:
// check the destination ID the operator typed, read that destination's
// settings alone (a problem with another destination must not stop this
// one), find the data volume with or without a running stack, make sure the
// pinned restic image is on the host, and stop cleanly on a signal. Shared
// by `restore.mjs --from` and `backup-verify.mjs`.
import { loadDestinationSettings, locateDataRoots, withBackupLock, withStopSignals } from "./backup-run.mjs";
import { DESTINATION_ID_PATTERN } from "./destination-config.mjs";
import { removeStaleRemoteStaging } from "./remote-fetch.mjs";
import { ensureResticImage, openResticSession } from "./restic.mjs";

const refuse = (code, message) => ({ ok: false, code, message });

/**
 * Reads and checks the settings of destination `id` alone and returns what a
 * fetch needs, or the refusal. Never throws for a settings problem.
 */
async function openDestination({ config, id, signal, logger, env, deps }) {
  const loaded = loadDestinationSettings({ config, ...(deps.locateRoots ?? locateDataRoots)(config), env, only: id });
  if (!loaded.ok) {
    return refuse("config_invalid", `The backup destination settings are invalid:\n- ${loaded.problems.join("\n- ")}`);
  }
  const rejected = loaded.rejected.find((entry) => entry.id === id);
  if (rejected !== undefined) {
    return refuse("config_invalid", `The settings for destination ${id} are invalid:\n- ${rejected.problems.join("\n- ")}`);
  }
  const destination = loaded.settings.destinations.find((entry) => entry.id === id);
  if (destination === undefined) {
    return refuse("config_invalid", `${id} is not in CONFAB_DESTINATIONS.`);
  }
  const image = loaded.settings.resticImage;
  if (!(await (deps.ensureImage ?? ensureResticImage)({ image, signal, logger }))) {
    return signal.aborted
      ? refuse("interrupted", "Stopped before the restic image was ready.")
      : refuse("image_unavailable", `The restic image ${image} is not on this host and could not be pulled: docker pull it by hand, then run this again.`);
  }
  const credentials = loaded.settings.credentials.get(id) ?? null;
  return {
    ok: true,
    destination,
    openSession: (restoreDir) => openResticSession({ destination, image, backupDir: config.backupDir, credentials, restoreDir, run: deps.run }),
  };
}

/**
 * Runs `body({ destination, openSession, signal, lock })` for destination
 * `id`. With `lock`, the backup lock is held for the whole run (a download
 * stages in the backup directory and a restore changes the live stack, so no
 * backup may run beside it) and an earlier run's leftover downloads are
 * removed first; without it (listing) nothing is written to disk. Each of
 * SIGINT, SIGTERM, SIGHUP and SIGQUIT stops the run at its next step, and so
 * does `stop` when it aborts (the drill's yield request), the image pull included.
 * `settle({ lock, value, signal })`, with `lock`, runs after the body (or a refusal)
 * while the lock is still held: the drill records its outcome there.
 *
 * @returns {Promise<{ value: object, interruptedBy: string | null }>} `value` is the body's result, or a refusal `{ ok: false, code, message }`
 */
export async function runForDestination({ config, id, purpose, logger, lock = true, notice, settle, stop = null, env = process.env, deps = {} }, body) {
  if (!DESTINATION_ID_PATTERN.test(id)) {
    return { value: refuse("config_invalid", "A destination ID is 1 to 16 characters of A-Z and 0-9."), interruptedBy: null };
  }
  const withDestination = async ({ signal: stopSignal, held = null }) => {
    const signal = stop === null ? stopSignal : AbortSignal.any([stopSignal, stop]);
    if (held !== null) {
      removeStaleRemoteStaging({ backupDir: config.backupDir, logger });
    }
    const opened = await openDestination({ config, id, signal, logger, env, deps });
    return opened.ok ? body({ destination: opened.destination, openSession: opened.openSession, signal, lock: held }) : opened;
  };
  return lock
    ? withBackupLock({ backupDir: config.backupDir, purpose, logger, notice }, async ({ lock: held, signal }) => {
        const value = await withDestination({ signal, held });
        // `signal` is the body's: a stop or `stop`, so a drill's post gives up its image pull when asked to give way.
        await settle?.({ lock: held, value, signal: stop === null ? signal : AbortSignal.any([signal, stop]) });
        return value;
      })
    : withStopSignals({ logger, notice }, ({ signal }) => withDestination({ signal }));
}
