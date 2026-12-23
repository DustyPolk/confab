/** A Channel's incoming webhooks, which any of its members may add, delete, or give a new address. */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";

import type { ChannelSummary } from "../shared/api";
import {
  MAX_WEBHOOKS_PER_CHANNEL,
  WEBHOOK_NAME_MAX_LENGTH,
  validateWebhookInput,
  type Webhook,
  type WebhookAddressResponse,
} from "../shared/webhooks";
import { ApiRequestError } from "./api";
import { Dialog } from "./ChannelSettingsDialogs";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { useUserIdentity } from "./user-identity";
import {
  createWebhook,
  deleteWebhook,
  fetchWebhooks,
  replaceWebhookAddress,
} from "./webhooks-api";

interface WebhooksDialogProps {
  channel: ChannelSummary;
  onClose: () => void;
  onSignedOut: () => void;
}

/** What the Member is asked to confirm, since it ends the address that a tool may be using. */
interface Question {
  webhookId: string;
  change: "address" | "delete";
}

export function WebhooksDialog({
  channel,
  onClose,
  onSignedOut,
}: WebhooksDialogProps): React.JSX.Element {
  const { resolveDisplayName } = useUserIdentity();
  const [webhooks, setWebhooks] = useState<Webhook[] | null>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [created, setCreated] = useState<WebhookAddressResponse | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);

  /** Runs one request. Says what went wrong, and returns null, when it fails. */
  const run = useCallback(
    async <T,>(request: () => Promise<T>, fallback: string): Promise<T | null> => {
      setBusy(true);
      setError(null);
      try {
        return await request();
      } catch (caught) {
        if (caught instanceof ApiRequestError && caught.status === 401) {
          onSignedOut();
          return null;
        }
        setError(
          caught instanceof ApiRequestError ? (caught.fields?.name ?? caught.message) : fallback,
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [onSignedOut],
  );

  const load = useCallback(async (): Promise<void> => {
    const list = await run(
      () => fetchWebhooks(channel.id),
      "Could not load the webhooks. Please try again.",
    );
    if (list !== null) {
      setWebhooks(list.webhooks);
    }
  }, [channel.id, run]);

  useEffect(() => {
    body.current?.focus();
    void load();
  }, [load]);

  useEffect(() => {
    addressInput.current?.focus();
    addressInput.current?.scrollIntoView({ block: "nearest" });
  }, [created]);

  function showAddress(result: WebhookAddressResponse): void {
    setCopied(null);
    setCreated(result);
  }

  async function add(): Promise<void> {
    const input = validateWebhookInput({ name });
    if (!input.ok) {
      setNameError(input.fields.name ?? "Enter a name.");
      nameInput.current?.focus();
      return;
    }
    const result = await run(
      () => createWebhook(channel.id, input.value),
      "Could not add the webhook. Please try again.",
    );
    if (result !== null) {
      setName("");
      setWebhooks((current) => [...(current ?? []), result.webhook]);
      showAddress(result);
    }
  }

  async function replaceAddress(webhookId: string): Promise<void> {
    setQuestion(null);
    const result = await run(
      () => replaceWebhookAddress(webhookId),
      "Could not make a new address. Please try again.",
    );
    if (result !== null) {
      setWebhooks(
        (current) =>
          current?.map((webhook) => (webhook.id === webhookId ? result.webhook : webhook)) ?? null,
      );
      showAddress(result);
    }
  }

  async function remove(webhookId: string): Promise<void> {
    setQuestion(null);
    const result = await run(
      () => deleteWebhook(webhookId),
      "Could not delete the webhook. Please try again.",
    );
    if (result !== null) {
      setWebhooks((current) => current?.filter(({ id }) => id !== webhookId) ?? null);
      setCreated((current) => (current?.webhook.id === webhookId ? null : current));
      body.current?.focus();
    }
  }

  function actionsFor(webhook: Webhook): React.JSX.Element {
    if (question?.webhookId !== webhook.id) {
      return (
        <Fragment key="actions">
          <button
            type="button"
            className="button button--ghost"
            disabled={busy}
            aria-label={`New address for ${webhook.name}`}
            onClick={() =>
              // A webhook that stopped has no working address to lose.
              webhook.stopped
                ? void replaceAddress(webhook.id)
                : setQuestion({ webhookId: webhook.id, change: "address" })
            }
          >
            New address
          </button>
          <button
            type="button"
            className="button button--ghost"
            disabled={busy}
            aria-label={`Delete ${webhook.name}`}
            onClick={() => setQuestion({ webhookId: webhook.id, change: "delete" })}
          >
            Delete
          </button>
        </Fragment>
      );
    }
    const deleting = question.change === "delete";
    return (
      <Fragment key="question">
        <p className="webhook-question">
          {deleting
            ? "Delete it? Its address stops working. Its messages stay."
            : "Make a new address? The old one stops working."}
        </p>
        <button
          type="button"
          className="button button--ghost"
          autoFocus
          onClick={() => {
            setQuestion(null);
            body.current?.focus();
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className={`button ${deleting ? "button--danger" : "button--primary"}`}
          onClick={() => void (deleting ? remove(webhook.id) : replaceAddress(webhook.id))}
        >
          {deleting ? "Delete webhook" : "Make new address"}
        </button>
      </Fragment>
    );
  }

  const isFull = (webhooks?.length ?? 0) >= MAX_WEBHOOKS_PER_CHANNEL;

  return (
    <Dialog
      title={`Webhooks in #${channel.slug}`}
      testId="webhooks-dialog"
      busy={busy}
      onClose={onClose}
    >
      <div className="webhooks-body" ref={body} tabIndex={-1} aria-busy={busy}>
        <p className="field-hint">
          A webhook is a secret address that lets a script or another tool post messages here. It
          can&apos;t read anything.
        </p>

        {error !== null ? (
          <div className="alert alert--error" role="alert">
            {error}
          </div>
        ) : null}

        {created !== null ? (
          <section className="invite-created" aria-labelledby="webhook-address-title">
            <h3 id="webhook-address-title">Address of {created.webhook.name}</h3>
            <p className="invite-created-note">
              Copy it now, it is shown only once. Anyone who has it can post here, so keep it
              secret.
            </p>
            <div className="invite-link-row">
              <input
                ref={addressInput}
                className="invite-link-input"
                type="text"
                aria-labelledby="webhook-address-title"
                value={created.address}
                readOnly
                onFocus={(event) => event.currentTarget.select()}
              />
              <button
                type="button"
                className="button button--primary"
                onClick={() => void copyToClipboard(created.address).then(setCopied)}
              >
                Copy address
              </button>
            </div>
            <p className="field-hint">
              GitHub, and tools that can post to Slack, take this address as it is. A script sends a
              POST request with JSON such as <code>{'{"text": "Backup finished"}'}</code>
            </p>
            {copied !== null ? (
              <p
                className={copied ? "alert alert--success" : "alert alert--error"}
                role={copied ? "status" : "alert"}
              >
                {copied ? "Copied to clipboard." : "Could not copy. Select the address and copy it."}
              </p>
            ) : null}
          </section>
        ) : null}

        {webhooks === null ? (
          error === null ? (
            <p className="muted">Loading webhooks…</p>
          ) : (
            <button type="button" className="button button--ghost" onClick={() => void load()}>
              Try again
            </button>
          )
        ) : (
          <>
            {webhooks.length > 0 ? (
              <ul className="webhook-list" aria-label="Webhooks">
                {webhooks.map((webhook) => (
                  <li key={webhook.id} className="webhook-row">
                    <div className="webhook-copy">
                      <strong>{webhook.name}</strong>
                      <span className={webhook.stopped ? "webhook-stopped" : "muted"}>
                        {webhook.stopped
                          ? `Stopped, because ${resolveDisplayName(webhook.createdBy)} is no longer in this Channel. A new address starts it again.`
                          : `Address made by ${resolveDisplayName(webhook.createdBy)}`}
                      </span>
                    </div>
                    <div className="webhook-actions">{actionsFor(webhook)}</div>
                  </li>
                ))}
              </ul>
            ) : null}

            {isFull ? (
              <p className="field-hint">
                A Channel can have at most {MAX_WEBHOOKS_PER_CHANNEL} webhooks.
              </p>
            ) : (
              <form
                className="field"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy) {
                    void add();
                  }
                }}
              >
                <label htmlFor="webhook-name">Name of a new webhook</label>
                <div className="webhook-add">
                  <input
                    ref={nameInput}
                    id="webhook-name"
                    type="text"
                    value={name}
                    placeholder="Backups"
                    maxLength={WEBHOOK_NAME_MAX_LENGTH}
                    autoComplete="off"
                    enterKeyHint="done"
                    aria-invalid={nameError !== null ? true : undefined}
                    aria-describedby={nameError !== null ? "webhook-name-error" : "webhook-name-hint"}
                    onChange={(event) => {
                      setName(event.target.value);
                      setNameError(null);
                    }}
                  />
                  <button type="submit" className="button button--primary" disabled={busy}>
                    Add webhook
                  </button>
                </div>
                {nameError !== null ? (
                  <p className="field-error" id="webhook-name-error" role="alert">
                    {nameError}
                  </p>
                ) : (
                  <p className="field-hint" id="webhook-name-hint">
                    Its messages show this name. It stops if you leave this Channel.
                  </p>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
