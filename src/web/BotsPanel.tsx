/** "Bots": the profile dialog's tab for the Member's own bots. */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  MAX_BOTS_PER_MEMBER,
  validateBotInput,
  type Bot,
  type BotKeyResponse,
  type BotReads,
} from "../shared/bots";
import { DISPLAY_NAME_MAX_LENGTH, validateTwoFactorCode } from "../shared/validation";
import { ApiRequestError } from "./api";
import { createBot, createBotKey, fetchBots, setBotReads, stopBot, type BotProof } from "./bots-api";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { FormField } from "./FormField";
import { useTwoFactorState } from "./use-two-factor-state";
import { useUserIdentity } from "./user-identity";

export interface BotsPanelProps {
  onSignedOut: () => void;
  /** While true, a stray click or Escape must not close the dialog: the key shows only once. */
  onHoldOpen: (hold: boolean) => void;
}

/** What the Member is asked first: for their password before a new key, or whether to stop. */
interface Question {
  botId: string;
  change: "key" | "stop";
}

type FieldErrors = Partial<Record<"displayName" | "handle" | "password" | "code", string>>;

/** No answer, a bot that was stopped, a Handle in use, and no room for another bot. */
const STALE_LIST_STATUSES: ReadonlySet<number> = new Set([0, 404, 409, 422]);

const EMPTY_FORM = { displayName: "", handle: "", password: "", code: "" };

export function BotsPanel({ onSignedOut, onHoldOpen }: BotsPanelProps): React.JSX.Element {
  const { resolveDisplayName } = useUserIdentity();
  const { value: twoFactor } = useTwoFactorState(onSignedOut);
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [created, setCreated] = useState<BotKeyResponse | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  // The server asks for a code by naming the field, also when this device couldn't learn that it is on.
  const [codeAsked, setCodeAsked] = useState(false);
  const needsCode = twoFactor?.on === true || codeAsked;

  // Closing while a key is on its way would lose it too.
  const holds = busy || created !== null;
  // Before the screen shows it, so that no key press falls in between.
  useLayoutEffect(() => {
    onHoldOpen(holds);
    return () => onHoldOpen(false);
  }, [holds, onHoldOpen]);

  const reportError = useCallback(
    (cause: unknown, fallback: string): void => {
      if (cause instanceof ApiRequestError && cause.status === 401) {
        onSignedOut();
        return;
      }
      if (!(cause instanceof ApiRequestError)) {
        setError(fallback);
      } else if (cause.fields !== undefined && Object.keys(cause.fields).length > 0) {
        setFieldErrors(cause.fields);
        if (cause.fields.code !== undefined) {
          setCodeAsked(true);
        }
      } else {
        setError(cause.message);
      }
    },
    [onSignedOut],
  );

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      try {
        const loaded = await fetchBots(signal);
        if (signal?.aborted !== true) {
          setBots(loaded.bots);
        }
      } catch (cause) {
        if (signal?.aborted !== true) {
          reportError(cause, "Could not load your bots. Please try again.");
        }
      }
    },
    [reportError],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    keyInput.current?.focus();
    keyInput.current?.scrollIntoView({ block: "nearest" });
  }, [created]);

  function edit(field: keyof typeof EMPTY_FORM, value: string): void {
    setForm((current) => ({ ...current, [field]: value }));
    setFieldErrors((current) => ({ ...current, [field]: undefined }));
  }

  function ask(next: Question | null): void {
    setQuestion(next);
    setForm((current) => ({ ...current, password: "", code: "" }));
    setFieldErrors({});
    setError(null);
  }

  async function run(request: () => Promise<void>, fallback: string): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setFieldErrors({});
    setError(null);
    try {
      await request();
    } catch (cause) {
      reportError(cause, fallback);
      // The list here may be old, and a request whose answer was lost may have made a bot.
      if (cause instanceof ApiRequestError && STALE_LIST_STATUSES.has(cause.status)) {
        if (cause.status === 404) {
          setQuestion(null);
        }
        await fetchBots().then(
          (loaded) => setBots(loaded.bots),
          () => undefined,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /** The password, and the code where one is needed, or what is missing. */
  function readProof(): { proof: BotProof; errors: FieldErrors } {
    const errors: FieldErrors = {};
    if (form.password === "") {
      errors.password = "Password is required.";
    }
    if (needsCode) {
      const code = validateTwoFactorCode({ code: form.code });
      if (!code.ok) {
        errors.code = code.fields.code;
      }
    }
    return {
      proof: { password: form.password, ...(needsCode ? { code: form.code } : {}) },
      errors,
    };
  }

  function showKey(result: BotKeyResponse): void {
    ask(null);
    setForm(EMPTY_FORM);
    setCopied(null);
    setCreated(result);
    setBots((current) => {
      const others = current ?? [];
      return others.some(({ id }) => id === result.bot.id)
        ? others.map((bot) => (bot.id === result.bot.id ? result.bot : bot))
        : [...others, result.bot];
    });
  }

  function add(): void {
    const input = validateBotInput(form);
    const { proof, errors } = readProof();
    if (!input.ok || Object.keys(errors).length > 0) {
      setFieldErrors({ ...(input.ok ? {} : input.fields), ...errors });
      return;
    }
    void run(
      async () => showKey(await createBot({ ...input.value, ...proof })),
      "Could not make the bot. Please try again.",
    );
  }

  function replaceKey(botId: string): void {
    const { proof, errors } = readProof();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    void run(
      async () => showKey(await createBotKey(botId, proof)),
      "Could not make a new key. Please try again.",
    );
  }

  function choose({ id, reads: before }: Bot, reads: BotReads): void {
    const show = (shown: BotReads): void =>
      setBots(
        (current) =>
          current?.map((bot) => (bot.id === id ? { ...bot, reads: shown } : bot)) ?? null,
      );
    void run(async () => {
      show(reads);
      try {
        await setBotReads(id, reads);
      } catch (cause) {
        show(before);
        throw cause;
      }
    }, "Could not change what the bot reads. Please try again.");
  }

  function stop(botId: string): void {
    void run(async () => {
      await stopBot(botId);
      setQuestion(null);
      setBots((current) => current?.filter(({ id }) => id !== botId) ?? null);
      setCreated((current) => (current?.bot.id === botId ? null : current));
      heading.current?.focus();
    }, "Could not stop the bot. Please try again.");
  }

  function proofFields(prefix: string): React.JSX.Element {
    return (
      <>
        <FormField
          id={`${prefix}-password`}
          label="Your password"
          type="password"
          autoComplete="current-password"
          value={form.password}
          error={fieldErrors.password}
          readOnly={busy}
          onChange={(value) => edit("password", value)}
        />
        {needsCode ? (
          <FormField
            id={`${prefix}-code`}
            label="Code from the app, or a recovery code"
            type="text"
            autoComplete="one-time-code"
            value={form.code}
            error={fieldErrors.code}
            readOnly={busy}
            onChange={(value) => edit("code", value)}
          />
        ) : null}
      </>
    );
  }

  /** It takes the focus where the button that asked is gone and no field follows. */
  function cancelButton(autoFocus?: boolean): React.JSX.Element {
    return (
      <button
        type="button"
        className="button button--ghost"
        autoFocus={autoFocus}
        disabled={busy}
        onClick={() => {
          ask(null);
          heading.current?.focus();
        }}
      >
        Cancel
      </button>
    );
  }

  function actionsFor(bot: Bot, name: string): React.JSX.Element {
    if (question?.botId !== bot.id) {
      return (
        <div className="webhook-actions" key="actions">
          <button
            type="button"
            className="button button--ghost"
            disabled={busy}
            aria-label={`New key for ${name}`}
            onClick={() => {
              setCreated(null);
              ask({ botId: bot.id, change: "key" });
            }}
          >
            New key
          </button>
          <button
            type="button"
            className="button button--ghost"
            disabled={busy}
            aria-label={`Stop ${name}`}
            onClick={() => ask({ botId: bot.id, change: "stop" })}
          >
            Stop
          </button>
        </div>
      );
    }
    if (question.change === "stop") {
      return (
        <Fragment key="stop">
          <p className="webhook-question">
            Stop it? This is final. Its handle can&apos;t be used again, and its messages stay.
          </p>
          <div className="webhook-actions">
            {cancelButton(true)}
            <button
              type="button"
              className="button button--danger"
              disabled={busy}
              onClick={() => stop(bot.id)}
            >
              Stop bot
            </button>
          </div>
        </Fragment>
      );
    }
    return (
      <form
        key="key"
        className="profile-form bot-key-form"
        aria-label={`New key for ${name}`}
        noValidate
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          replaceKey(bot.id);
        }}
      >
        <p>
          {bot.needsKey
            ? "Make a new key to start it again."
            : "Make a new key? The old one stops working."}
        </p>
        {proofFields("bot-key")}
        <div className="form-actions">
          <button type="submit" className="button button--primary" disabled={busy}>
            {busy ? "Checking…" : "Make new key"}
          </button>
          {cancelButton()}
        </div>
      </form>
    );
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="bots-heading">
        Your bots
      </h3>
      <p className="field-hint">
        A bot is a program that takes part in Channels under its own name. It can only be where you
        are.
      </p>

      {error !== null ? (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      ) : null}

      {created !== null ? (
        <section className="invite-created" aria-labelledby="bot-key-title">
          <h3 id="bot-key-title">Key of {created.bot.displayName}</h3>
          <p className="invite-created-note">
            Copy it now, it is shown only once. Anyone who has it can read and post as this bot, so
            keep it secret.
          </p>
          <div className="invite-link-row">
            <input
              ref={keyInput}
              className="invite-link-input"
              type="text"
              aria-labelledby="bot-key-title"
              value={created.key}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
            <button
              type="button"
              className="button button--primary"
              onClick={() => void copyToClipboard(created.key).then(setCopied)}
            >
              Copy key
            </button>
          </div>
          {copied !== null ? (
            <p
              className={copied ? "alert alert--success" : "alert alert--error"}
              role={copied ? "status" : "alert"}
            >
              {copied ? "Copied to clipboard." : "Could not copy. Select the key and copy it."}
            </p>
          ) : null}
          <p className="field-hint bot-key-use">
            A script sends it with each request as <code>Authorization: Bearer &lt;key&gt;</code>.
            Add the bot to a Channel before it posts there.
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="button button--ghost"
              onClick={() => {
                setCreated(null);
                heading.current?.focus();
              }}
            >
              Done
            </button>
          </div>
        </section>
      ) : null}

      {bots === null ? (
        error === null ? (
          <p className="field-hint" role="status">
            Loading…
          </p>
        ) : (
          <button
            type="button"
            className="button button--ghost"
            onClick={() => {
              setError(null);
              void load();
            }}
          >
            Try again
          </button>
        )
      ) : (
        <>
          {bots.length > 0 ? (
            <ul className="webhook-list" aria-label="Your bots">
              {bots.map((bot) => {
                const name = resolveDisplayName(bot);
                return (
                  <li key={bot.id} className="webhook-row">
                    <div className="webhook-copy">
                      <strong>{name}</strong>
                      <span className="muted">@{bot.handle}</span>
                      {bot.needsKey ? (
                        <span className="webhook-stopped">
                          Needs a new key, because your password changed.
                        </span>
                      ) : null}
                    </div>
                    {actionsFor(bot, name)}
                    <label className="profile-notification-toggle bot-reads">
                      <input
                        type="checkbox"
                        aria-label={`${name} reads every message in its Channels`}
                        aria-describedby={`bot-reads-${bot.id}`}
                        checked={bot.reads === "all"}
                        aria-disabled={busy}
                        onChange={(event) =>
                          choose(bot, event.currentTarget.checked ? "all" : "mentions")
                        }
                      />
                      <span className="profile-notification-copy">
                        <span className="profile-notification-title">
                          Reads every message in its Channels
                        </span>
                        <span className="profile-notification-desc" id={`bot-reads-${bot.id}`}>
                          {bot.reads === "all"
                            ? "Its program receives everything posted there."
                            : "Now it reads only messages that mention it, and threads it takes part in."}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted">You have no bots.</p>
          )}

          {/* One thing to do at a time: a question or a new key comes first. */}
          {question !== null || created !== null ? null : bots.length >= MAX_BOTS_PER_MEMBER ? (
            <p className="field-hint">You can have at most {MAX_BOTS_PER_MEMBER} bots.</p>
          ) : (
            <form
              className="profile-form bot-new-form"
              aria-labelledby="bot-new-heading"
              noValidate
              aria-busy={busy}
              onSubmit={(event) => {
                event.preventDefault();
                add();
              }}
            >
              <h3 id="bot-new-heading">New bot</h3>
              <FormField
                id="bot-name"
                label="Name"
                type="text"
                autoComplete="off"
                autoCapitalize="words"
                maxLength={DISPLAY_NAME_MAX_LENGTH}
                value={form.displayName}
                error={fieldErrors.displayName}
                readOnly={busy}
                onChange={(value) => edit("displayName", value)}
              />
              <FormField
                id="bot-handle"
                label="Handle"
                type="text"
                autoComplete="off"
                hint="What people type after @ to mention it. It can't be changed."
                value={form.handle}
                error={fieldErrors.handle}
                readOnly={busy}
                onChange={(value) => edit("handle", value)}
              />
              {proofFields("bot")}
              <div className="form-actions">
                <button type="submit" className="button button--primary" disabled={busy}>
                  {busy ? "Checking…" : "Make bot"}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </>
  );
}
