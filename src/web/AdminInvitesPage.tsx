import { useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  EmailDelivery,
  InviteStatus,
  InviteSummary,
} from "../shared/api";
import { validateCreateInviteInput } from "../shared/validation";
import { ApiRequestError, createInvite, fetchInvites, resendInvite, revokeInvite } from "./api";
import { describeEmailFailure } from "./email-delivery";
import { mayHaveReachedTheServer } from "./request-outcome";

interface AdminInvitesPageProps {
  session: AuthSessionResponse;
  onSignedOut: () => void;
}

const STATUS_LABELS: Record<InviteStatus, string> = {
  pending: "Pending",
  used: "Used",
  revoked: "Revoked",
  expired: "Expired",
};

function formatTimestamp(iso: string | null): string {
  if (iso === null) {
    return "unknown";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "unknown";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const CREATE_MAY_HAVE_WORKED =
  "The request did not finish, so the invite may have been created and emailed. The list below is up to date. Check it before trying again.";
const RESEND_MAY_HAVE_WORKED =
  "The request did not finish, so the invite may have been resent, which replaces its link. The list below is up to date. Check it before trying again.";

function describeInviteTiming(invite: InviteSummary): string {
  switch (invite.status) {
    case "pending":
      return `Expires ${formatTimestamp(invite.expiresAt)}`;
    case "used":
      return invite.usedBy === null
        ? `Used ${formatTimestamp(invite.usedAt)}`
        : `Used ${formatTimestamp(invite.usedAt)} by @${invite.usedBy.handle}`;
    case "revoked":
      return `Revoked ${formatTimestamp(invite.revokedAt)}`;
    case "expired":
      return `Expired ${formatTimestamp(invite.expiresAt)}`;
  }
}

interface CreatedInvite {
  invite: InviteSummary;
  inviteUrl: string;
  delivery: EmailDelivery;
  resent: boolean;
}

/**
 * Admin invitations surface: create a single-use email-bound link, see its
 * one-time URL (the only place the raw token appears), review invite metadata
 * and derived statuses, and revoke pending invites. When the deployment can
 * send email, the invite is also emailed, a failed send says so and leaves the
 * link to copy, and a pending invite can be resent (a fresh link replaces the
 * old one). Non-Admins never reach this screen; the API and Workspace DO
 * enforce Admin authority independently.
 */
export function AdminInvitesPage({
  session,
  onSignedOut,
}: AdminInvitesPageProps): React.JSX.Element {
  const [invites, setInvites] = useState<InviteSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listAttempt, setListAttempt] = useState(0);

  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const emailEnabled = session.emailEnabled;
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const emailInputRef = useRef<HTMLInputElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);

  // The link is shown once. An emailed link already reached its invitee, so
  // replacing it on screen loses nothing. One that was not emailed exists only
  // here: another create or resend waits until the Admin copies or dismisses it.
  const linkAtRisk = created !== null && created.delivery.status !== "sent" && !copied;
  const sendBlocked = creating || resendingId !== null || linkAtRisk;

  // The button that was pressed is disabled while the request runs and the row
  // that held Resend is replaced when it finishes, so focus would fall to the
  // page. The result heading is the next thing to read.
  useEffect(() => {
    if (created !== null) {
      resultHeadingRef.current?.focus();
    }
  }, [created]);

  useEffect(() => {
    const controller = new AbortController();
    setInvites(null);
    setListError(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchInvites(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setInvites(result.invites);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setListError(error.message);
          return;
        }
        setListError("Could not load invites. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [listAttempt, onSignedOut]);

  async function handleCreate(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sendBlocked) {
      return;
    }
    const validation = validateCreateInviteInput({ email });
    if (!validation.ok) {
      setEmailError(validation.fields.email);
      setFormError(null);
      emailInputRef.current?.focus();
      return;
    }

    setCreating(true);
    setEmailError(undefined);
    setFormError(null);
    setCreated(null);
    setCopied(false);
    setCopyError(null);
    setRevokeError(null);
    try {
      const result = await createInvite(validation.values.email);
      setCreated({
        invite: result.invite,
        inviteUrl: result.inviteUrl,
        delivery: result.delivery,
        resent: false,
      });
      setListError(null);
      setInvites((current) => [
        result.invite,
        ...(current ?? []).filter((invite) => invite.id !== result.invite.id),
      ]);
      setEmail("");
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (error.fields?.email !== undefined) {
          setEmailError(error.fields.email);
          return;
        }
        if (mayHaveReachedTheServer(error)) {
          setFormError(CREATE_MAY_HAVE_WORKED);
          void refreshInvites();
          return;
        }
        setFormError(error.message);
      } else {
        setFormError(CREATE_MAY_HAVE_WORKED);
        void refreshInvites();
      }
    } finally {
      setCreating(false);
    }
  }

  /** Reloads the list without clearing it, to show what a request that did not finish really did. */
  async function refreshInvites(): Promise<void> {
    try {
      const result = await fetchInvites();
      setInvites(result.invites);
      setListError(null);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        onSignedOut();
      }
    }
  }

  async function handleCopy(): Promise<void> {
    if (created === null) {
      return;
    }
    try {
      await navigator.clipboard.writeText(created.inviteUrl);
      setCopied(true);
      setCopyError(null);
    } catch {
      setCopied(false);
      setCopyError("Could not copy automatically. Select the link and copy it.");
      linkInputRef.current?.focus();
      linkInputRef.current?.select();
    }
  }

  async function handleResend(invite: InviteSummary): Promise<void> {
    if (revokingId !== null || sendBlocked) {
      return;
    }
    setResendingId(invite.id);
    setRevokeError(null);
    setCopied(false);
    setCopyError(null);
    try {
      const result = await resendInvite(invite.id);
      setCreated({
        invite: result.invite,
        inviteUrl: result.inviteUrl,
        delivery: result.delivery,
        resent: true,
      });
      setInvites((current) => [
        result.invite,
        ...(current ?? [])
          .filter((entry) => entry.id !== result.invite.id)
          .map((entry) => (entry.id === result.revokedInvite.id ? result.revokedInvite : entry)),
      ]);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (mayHaveReachedTheServer(error)) {
          setRevokeError(RESEND_MAY_HAVE_WORKED);
          void refreshInvites();
          return;
        }
        setRevokeError(error.message);
        // The invite may have been used or revoked since the list loaded.
        if (error.status === 409 || error.status === 404) {
          setListAttempt((attempt) => attempt + 1);
        }
      } else {
        setRevokeError(RESEND_MAY_HAVE_WORKED);
        void refreshInvites();
      }
    } finally {
      setResendingId(null);
    }
  }

  async function handleRevoke(invite: InviteSummary): Promise<void> {
    if (revokingId !== null || resendingId !== null) {
      return;
    }
    setRevokingId(invite.id);
    setRevokeError(null);
    try {
      const result = await revokeInvite(invite.id);
      setInvites((current) =>
        (current ?? []).map((entry) =>
          entry.id === result.invite.id ? result.invite : entry,
        ),
      );
      // Revoking the invite whose one-time link is on screen makes that link
      // useless, so remove it rather than leaving a dead URL visible.
      if (created?.invite.id === result.invite.id) {
        setCreated(null);
        setCopied(false);
        setCopyError(null);
      }
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setRevokeError(error.message);
      } else {
        setRevokeError("Could not revoke the invite. Please try again.");
      }
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div className="admin-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>Invitations</h2>
        <p className="conversation-subtitle">
          {emailEnabled
            ? `Invite people to ${session.workspace.name}. Each invite is emailed to the address it is bound to. Each link is single-use and expires after 7 days.`
            : `Invite people to ${session.workspace.name}. Each link is bound to one email, single-use, and expires after 7 days; deliver it out of band.`}
        </p>
      </header>

      <div className="page-scroll">
        <div className="page-scroll-inner">

      <section className="admin-section" aria-labelledby="create-invite-heading">
        <h3 id="create-invite-heading">Create an invite</h3>
        <form
          className="admin-form"
          noValidate
          aria-busy={creating}
          onSubmit={(event) => {
            void handleCreate(event);
          }}
        >
          {formError !== null ? (
            <div className="alert alert--error" role="alert">
              {formError}
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="invite-email">Email</label>
            <input
              id="invite-email"
              ref={emailInputRef}
              name="email"
              type="email"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                setEmailError(undefined);
                setFormError(null);
              }}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="person@example.com"
              disabled={creating}
              aria-invalid={emailError !== undefined ? true : undefined}
              aria-describedby={
                emailError !== undefined ? "invite-email-error" : "invite-email-hint"
              }
            />
            <p className="field-hint" id="invite-email-hint">
              The invite is bound to this email; the invitee cannot change it. Emails that
              already belong to a Member or Admin cannot be invited.
            </p>
            {emailError !== undefined ? (
              <p className="field-error" id="invite-email-error">
                {emailError}
              </p>
            ) : null}
          </div>
          <div className="form-actions">
            <button
              className="button button--primary"
              type="submit"
              disabled={sendBlocked}
              aria-describedby={linkAtRisk ? "invite-link-guard" : undefined}
            >
              {creating ? "Creating…" : "Create invite"}
            </button>
          </div>
        </form>
      </section>

      {created !== null ? (
        <section
          className={
            created.delivery.status === "failed"
              ? "invite-created invite-created--failed"
              : "invite-created"
          }
          aria-labelledby="invite-created-heading"
        >
          <h3 id="invite-created-heading" ref={resultHeadingRef} tabIndex={-1}>
            {created.delivery.status === "failed"
              ? created.resent
                ? "Invite resent, but the email was not sent"
                : "Invite created, but the email was not sent"
              : created.resent
                ? "Invite resent"
                : "Invite created"}
          </h3>
          <CreatedNote created={created} />
          <div className="field">
            <label htmlFor="invite-link">Invite link</label>
            <input
              id="invite-link"
              ref={linkInputRef}
              name="inviteLink"
              type="text"
              value={created.inviteUrl}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
          </div>
          <div className="form-actions">
            <button
              className="button button--primary"
              type="button"
              onClick={() => {
                void handleCopy();
              }}
            >
              Copy link
            </button>
            <button
              className="button button--ghost"
              type="button"
              onClick={() => {
                setCreated(null);
                setCopied(false);
                setCopyError(null);
              }}
            >
              Dismiss
            </button>
          </div>
          {linkAtRisk ? (
            <p className="field-hint" id="invite-link-guard">
              Creating or resending another invite waits until you copy or dismiss this link, so it
              is not lost.
            </p>
          ) : null}
          {copied ? (
            <p className="alert alert--success" role="status">
              Copied to clipboard.
            </p>
          ) : null}
          {copyError !== null ? (
            <p className="alert alert--error" role="alert">
              {copyError}
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="admin-section" aria-labelledby="invite-list-heading">
        <h3 id="invite-list-heading">All invites</h3>
        {revokeError !== null ? (
          <div className="alert alert--error" role="alert">
            {revokeError}
          </div>
        ) : null}
        {listError !== null ? (
          <div className="invite-list-state">
            <div className="alert alert--error" role="alert">
              {listError}
            </div>
            <button
              className="button button--ghost"
              type="button"
              onClick={() => setListAttempt((attempt) => attempt + 1)}
            >
              Try again
            </button>
          </div>
        ) : invites === null ? (
          <p className="muted" role="status">
            Loading invites…
          </p>
        ) : invites.length === 0 ? (
          <p className="muted">No invites yet.</p>
        ) : (
          <ul className="invite-list">
            {invites.map((invite) => (
              <li className="invite-card" key={invite.id}>
                <div className="invite-card-main">
                  <div className="invite-card-head">
                    <p className="invite-card-email">{invite.email}</p>
                    <span className={`status-badge status-badge--${invite.status}`}>
                      {STATUS_LABELS[invite.status]}
                    </span>
                  </div>
                  <p className="invite-card-meta">
                    Invited by @{invite.createdBy.handle} · {describeInviteTiming(invite)}
                  </p>
                </div>
                {invite.status === "pending" && emailEnabled ? (
                  <div className="form-actions">
                    <button
                      className="button button--ghost"
                      type="button"
                      aria-label={`Resend invite to ${invite.email}`}
                      disabled={revokingId !== null || sendBlocked}
                      aria-describedby={linkAtRisk ? "invite-link-guard" : undefined}
                      onClick={() => {
                        void handleResend(invite);
                      }}
                    >
                      {resendingId === invite.id ? "Resending…" : "Resend"}
                    </button>
                    <button
                      className="button button--ghost"
                      type="button"
                      aria-label={`Revoke invite for ${invite.email}`}
                      disabled={revokingId !== null || resendingId !== null}
                      onClick={() => {
                        void handleRevoke(invite);
                      }}
                    >
                      {revokingId === invite.id ? "Revoking…" : "Revoke"}
                    </button>
                  </div>
                ) : invite.status === "pending" ? (
                  <button
                    className="button button--ghost"
                    type="button"
                    aria-label={`Revoke invite for ${invite.email}`}
                    disabled={revokingId !== null}
                    onClick={() => {
                      void handleRevoke(invite);
                    }}
                  >
                    {revokingId === invite.id ? "Revoking…" : "Revoke"}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
        </div>
      </div>
    </div>
  );
}

function CreatedNote({ created }: { created: CreatedInvite }): React.JSX.Element {
  const { delivery, invite, resent } = created;
  switch (delivery.status) {
    case "sent":
      return (
        <p className="invite-created-note" role="status">
          Emailed to {invite.email}. {resent ? "The previous link no longer works. " : ""}
          The link is shown below, once, in case you want to share it another way.
        </p>
      );
    case "failed": {
      const failure = describeEmailFailure(delivery.reason);
      return (
        <p className="invite-created-note" role="alert">
          {failure.summary} {failure.hint}{" "}
          {resent ? "The previous link no longer works. " : ""}
          Copy the link below now, it is shown only once, and share it with {invite.email} yourself.
        </p>
      );
    }
    case "not_configured":
      return (
        <p className="invite-created-note">
          {resent ? "The previous link no longer works. " : ""}
          This link is shown only once. Copy it now and share it out of band with {invite.email}.
        </p>
      );
  }
}
