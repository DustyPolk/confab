/** Importing a Slack export, on the Admin Workspace page. The browser reads the file and sends it in parts. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { SlackImport } from "../shared/slack-import";
import { ApiRequestError } from "./api";
import { dateText } from "./date-text";
import {
  fetchSlackImports,
  publishSlackImport,
  removeSlackImport,
  sendSlackExport,
} from "./slack-import-api";
import type { SlackExport } from "./slack-export/read-export";

type Work =
  | { step: "idle" }
  | { step: "reading"; done: number }
  | { step: "read"; file: SlackExport }
  | { step: "sending"; file: SlackExport; messages: number }
  | { step: "publishing" | "removing"; importId: string };

const day = dateText({ year: "numeric", month: "short", day: "numeric" });
const count = (value: number, one: string, many = `${one}s`): string =>
  `${value.toLocaleString()} ${value === 1 ? one : many}`;
const messagesIn = (channels: ReadonlyArray<{ messages: number }>): number =>
  channels.reduce((sum, channel) => sum + channel.messages, 0);

function stateText({ status }: SlackImport, complete: boolean): string {
  switch (status) {
    case "importing":
      return complete
        ? "Ready to publish. Nobody can see it yet."
        : "Not finished. Choose the same file again to go on. Nobody can see it yet.";
    case "publishing":
      return "Not all of it is published yet.";
    case "published":
      return "Published.";
    case "removing":
      return "Not all of it is removed yet.";
  }
}

function ChannelList({ channels }: { channels: ReadonlyArray<{ key: string; name: string; messages: number }> }) {
  return (
    <details className="slack-import-channels">
      <summary>Show channels</summary>
      <ul aria-label="Channels in the import">
        {channels.map(({ key, name, messages }) => (
          <li key={key}>
            <span>#{name}</span> <span className="muted">{count(messages, "message")}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function FileSummary({ file }: { file: SlackExport }): React.JSX.Element {
  const { privateConversations, notices, files } = file.leftOut;
  return (
    <>
      <p>
        The file has {count(file.channels.length, "public channel")}, {count(file.messages, "message")}, and{" "}
        {count(file.people.length, "person", "people")}.
      </p>
      {privateConversations > 0 ? (
        <p className="muted">
          {count(privateConversations, "private channel or direct message", "private channels and direct messages")}{" "}
          in it won&apos;t be imported.
        </p>
      ) : null}
      {notices > 0 ? (
        <p className="muted">
          {count(notices, "notice")} such as “Ada joined” won&apos;t be imported.
        </p>
      ) : null}
      {files > 0 ? (
        <p className="muted">
          {count(files, "attached file")} won&apos;t be copied. The messages link to them on Slack.
        </p>
      ) : null}
      <ChannelList channels={file.channels} />
    </>
  );
}

export function SlackImportSection({ onSignedOut }: { onSignedOut: () => void }): React.JSX.Element {
  const [imports, setImports] = useState<SlackImport[] | null>(null);
  /** The import whose file this page has sent to the end. */
  const [completeId, setCompleteId] = useState<string | null>(null);
  const [work, setWork] = useState<Work>({ step: "idle" });
  const [askingId, setAskingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const running = useRef<AbortController | null>(null);
  const busy = work.step !== "idle" && work.step !== "read";

  const reportError = useCallback(
    (cause: unknown): void => {
      if (cause instanceof ApiRequestError && cause.status === 401) {
        onSignedOut();
        return;
      }
      setError(cause instanceof Error && cause.message !== "" ? cause.message : "Something went wrong. Please try again.");
    },
    [onSignedOut],
  );

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      try {
        const loaded = await fetchSlackImports(signal);
        if (signal?.aborted !== true) {
          setImports(loaded);
        }
      } catch (cause) {
        if (signal?.aborted !== true) {
          reportError(cause);
        }
      }
    },
    [reportError],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
      running.current?.abort();
      running.current = null;
    };
  }, [load]);

  useEffect(() => {
    if (!busy) {
      return;
    }
    const ask = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [busy]);

  /** One thing at a time. Whatever became of it, the list shows what the server has. */
  async function run(first: Work, task: (signal: AbortSignal) => Promise<Work | void>): Promise<void> {
    const controller = new AbortController();
    running.current = controller;
    setWork(first);
    setAskingId(null);
    setError(null);
    setAnnouncement("");
    let next: Work | void = undefined;
    try {
      next = await task(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) {
        reportError(cause);
      }
    }
    // Aborted by "Stop" or because the page is gone, which only the effect above knows.
    if (running.current !== controller) {
      return;
    }
    running.current = null;
    setWork(next ?? { step: "idle" });
    await load();
  }

  const choose = (file: File): Promise<void> =>
    run({ step: "reading", done: 0 }, async (signal) => {
      const { readSlackExport } = await import("./slack-export/read-export");
      const read = await readSlackExport(file, (done) => setWork({ step: "reading", done }), signal);
      return { step: "read", file: read };
    });

  const start = (file: SlackExport): Promise<void> =>
    run({ step: "sending", file, messages: 0 }, async (signal) => {
      const sent = await sendSlackExport(file, (messages) => setWork({ step: "sending", file, messages }), signal);
      if (sent.status === "publishing" || sent.status === "removing") {
        setError(`This file’s import isn’t ${sent.status === "publishing" ? "published" : "removed"} to the end. Finish that first.`);
        return;
      }
      setCompleteId(sent.id);
      setAnnouncement(
        sent.status === "importing" ? "Everything is here. Look at the names, then publish it." : "This file is imported already.",
      );
    });

  const publish = (importId: string): Promise<void> =>
    run({ step: "publishing", importId }, async (signal) => {
      await publishSlackImport(importId, signal);
      setAnnouncement("Published. Everyone can find the channels now.");
    });

  const remove = (importId: string): Promise<void> =>
    run({ step: "removing", importId }, async (signal) => {
      await removeSlackImport(importId, signal);
      setAnnouncement("The import is removed.");
    });

  return (
    <section className="admin-section slack-import" aria-labelledby="slack-import-heading">
      <h3 id="slack-import-heading">Import from Slack</h3>
      <p className="muted">
        Bring the public channels of a Slack export here, with their threads and reactions. Your browser reads the ZIP
        file. Private channels and direct messages never leave your computer. Nobody sees anything until you publish it.
        People are matched to members by email address, and every imported message says “From Slack”.
      </p>
      {error !== null ? (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      ) : null}
      <p className={announcement === "" ? "sr-only" : "alert alert--success"} role="status">
        {announcement}
      </p>

      <input
        ref={fileInput}
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-label="Slack export file"
        accept=".zip,application/zip"
        disabled={busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          // The same file can be chosen again.
          event.target.value = "";
          if (file !== undefined) {
            void choose(file);
          }
        }}
      />
      {work.step === "idle" || work.step === "publishing" || work.step === "removing" ? (
        <div className="form-actions">
          <button
            type="button"
            className="button button--ghost"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            Choose export file
          </button>
        </div>
      ) : null}
      {work.step === "reading" ? (
        <div className="slack-import-progress">
          <label htmlFor="slack-import-reading">Reading the file…</label>
          <progress id="slack-import-reading" max={1} value={work.done} />
          <button type="button" className="button button--ghost" onClick={() => running.current?.abort()}>
            Stop
          </button>
        </div>
      ) : null}
      {work.step === "read" ? (
        <div className="slack-import-file">
          <FileSummary file={work.file} />
          <div className="form-actions">
            <button type="button" className="button button--primary" autoFocus onClick={() => void start(work.file)}>
              Import
            </button>
            <button type="button" className="button button--ghost" onClick={() => setWork({ step: "idle" })}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {work.step === "sending" ? (
        <div className="slack-import-progress">
          <label htmlFor="slack-import-sending">
            {work.messages.toLocaleString()} of {count(work.file.messages, "message")}. Keep this page open.
          </label>
          <progress id="slack-import-sending" max={Math.max(work.file.messages, 1)} value={work.messages} />
          <button type="button" className="button button--ghost" onClick={() => running.current?.abort()}>
            Stop
          </button>
        </div>
      ) : null}

      {imports !== null && imports.length > 0 ? (
        <ul className="webhook-list" aria-label="Slack imports">
          {imports.map((item) => {
            const complete = item.id === completeId;
            const working = "importId" in work && work.importId === item.id;
            return (
              <li key={item.id} className="webhook-row" data-testid="slack-import">
                <div className="webhook-copy">
                  <strong>Import of {day(new Date(item.createdAt))}</strong>
                  <span className="muted">
                    {count(item.channels.length, "channel")}, {count(messagesIn(item.channels), "message")}.{" "}
                    {item.matched} of {count(item.people, "person", "people")} matched to members.
                  </span>
                  <span>
                    {working ? (work.step === "publishing" ? "Publishing…" : "Removing…") : stateText(item, complete)}
                  </span>
                  <ChannelList channels={item.channels.map(({ key, slug, messages }) => ({ key, name: slug, messages }))} />
                </div>
                {askingId === item.id ? (
                  <p className="webhook-question">
                    Remove its channels and messages? This is final. You can import the file again.
                  </p>
                ) : null}
                <div className="webhook-actions">
                  {askingId === item.id ? (
                    <>
                      <button type="button" className="button button--ghost" autoFocus onClick={() => setAskingId(null)}>
                        Cancel
                      </button>
                      <button type="button" className="button button--danger" onClick={() => void remove(item.id)}>
                        Remove import
                      </button>
                    </>
                  ) : (
                    <>
                      {(item.status === "importing" && complete) || item.status === "publishing" ? (
                        <button
                          type="button"
                          className="button button--primary"
                          disabled={work.step !== "idle"}
                          onClick={() => void publish(item.id)}
                        >
                          Publish
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="button button--ghost"
                        disabled={work.step !== "idle"}
                        onClick={() => (item.status === "removing" ? void remove(item.id) : setAskingId(item.id))}
                      >
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
