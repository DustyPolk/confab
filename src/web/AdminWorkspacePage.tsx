import { useEffect, useRef, useState } from "react";

import type { AuthSessionResponse } from "../shared/api";
import { validateWorkspaceUpdateInput } from "../shared/validation";
import { ApiRequestError, fetchSession, updateWorkspace } from "./api";

interface AdminWorkspacePageProps {
  session: AuthSessionResponse;
  onSessionChange: (session: AuthSessionResponse) => void;
  onSignedOut: () => void;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "unknown";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Admin Workspace settings: rename the Workspace. Saving updates the session
 * state immediately so the shell header, document title, and current session
 * reflect the new name; the change persists and is returned by every later
 * Workspace/session read. Non-Admins never reach this screen or endpoint.
 */
export function AdminWorkspacePage({
  session,
  onSessionChange,
  onSignedOut,
}: AdminWorkspacePageProps): React.JSX.Element {
  const [name, setName] = useState(session.workspace.name);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setName(session.workspace.name);
  }, [session.workspace.name]);

  async function refreshAfterForbidden(): Promise<void> {
    try {
      const fresh = await fetchSession();
      if (fresh === null) {
        onSignedOut();
        return;
      }
      onSessionChange(fresh);
    } catch {
      // Leave the error visible; the next request will re-check the session.
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) {
      return;
    }
    const validation = validateWorkspaceUpdateInput({ name });
    if (!validation.ok) {
      setFieldError(validation.fields.name ?? "Enter a valid Workspace name.");
      setFormError(null);
      setSuccess(false);
      nameInputRef.current?.focus();
      return;
    }

    setSaving(true);
    setFieldError(null);
    setFormError(null);
    setSuccess(false);
    try {
      const result = await updateWorkspace(validation.values.name);
      onSessionChange({ ...session, workspace: result.workspace });
      setName(result.workspace.name);
      setSuccess(true);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        if (error.fields?.name !== undefined) {
          setFieldError(error.fields.name);
          nameInputRef.current?.focus();
          return;
        }
        setFormError(error.message);
        if (error.status === 403) {
          void refreshAfterForbidden();
        }
      } else {
        setFormError("Could not rename the Workspace. Please try again.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="admin-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>Workspace settings</h2>
        <p className="conversation-subtitle">
          Manage the name Members see for {session.workspace.name}.
        </p>
      </header>

      <div className="page-scroll">
        <div className="page-scroll-inner">

      <section className="admin-section" aria-labelledby="workspace-name-heading">
        <h3 id="workspace-name-heading">Workspace name</h3>
        <form
          className="admin-form"
          noValidate
          aria-busy={saving}
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          {formError !== null ? (
            <div className="alert alert--error" role="alert">
              {formError}
            </div>
          ) : null}
          {success ? (
            <p className="alert alert--success" role="status">
              Workspace name updated.
            </p>
          ) : null}
          <div className="field">
            <label htmlFor="workspace-name">Workspace name</label>
            <input
              id="workspace-name"
              ref={nameInputRef}
              name="workspaceName"
              type="text"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setFieldError(null);
                setFormError(null);
                setSuccess(false);
              }}
              autoComplete="off"
              disabled={saving}
              aria-invalid={fieldError !== null ? true : undefined}
              aria-describedby={
                fieldError !== null ? "workspace-name-hint workspace-name-error" : "workspace-name-hint"
              }
            />
            <p className="field-hint" id="workspace-name-hint">
              1–80 characters. Members see the updated name as soon as they refresh or sign in.
            </p>
            {fieldError !== null ? (
              <p className="field-error" id="workspace-name-error">
                {fieldError}
              </p>
            ) : null}
          </div>
          <div className="form-actions">
            <button className="button button--primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save workspace name"}
            </button>
          </div>
        </form>
      </section>

      <section className="admin-section" aria-labelledby="workspace-details-heading">
        <h3 id="workspace-details-heading">Workspace details</h3>
        <dl className="invite-facts">
          <div>
            <dt>Workspace ID</dt>
            <dd>{session.workspace.id}</dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatTimestamp(session.workspace.createdAt)}</dd>
          </div>
          <div>
            <dt>Your role</dt>
            <dd>{session.membership.role === "admin" ? "Admin" : "Member"}</dd>
          </div>
        </dl>
        <p className="muted">
          The Workspace ID and creation time are fixed. Renaming the Workspace does not change
          Channels, Messages, or Member accounts.
        </p>
      </section>
        </div>
      </div>
    </div>
  );
}
