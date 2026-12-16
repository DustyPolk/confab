import { useEffect } from "react";

/**
 * Placeholder sign-in screen. Sign-in, sessions UI, and profile management are
 * built in the sign-in ticket; until then an unauthenticated visitor to a
 * configured deployment is directed here rather than to the setup page.
 */
export function SignInPage(): React.JSX.Element {
  useEffect(() => {
    document.title = "Sign in · Team Chat";
  }, []);

  return (
    <div className="auth-layout">
      <div className="auth-brand" aria-hidden="true">
        <span className="brand-mark">
          <svg viewBox="0 0 32 32" role="presentation" focusable="false">
            <path
              d="M6 8.5A3.5 3.5 0 0 1 9.5 5h13A3.5 3.5 0 0 1 26 8.5v9a3.5 3.5 0 0 1-3.5 3.5H15l-6.2 4.7a.75.75 0 0 1-1.2-.6V21.2A3.5 3.5 0 0 1 6 17.5v-9Z"
              fill="currentColor"
            />
          </svg>
        </span>
        <span className="brand-name">Team Chat</span>
      </div>

      <main className="auth-card auth-card--narrow">
        <header className="auth-card-header">
          <p className="eyebrow">Welcome back</p>
          <h1>Sign in</h1>
          <p className="auth-intro">
            This deployment has already been set up. Sign-in and account invitations are not
            available yet; once they are, you will be able to sign in with your email and password.
          </p>
        </header>
      </main>

      <p className="auth-footer">Team Chat · Self-hosted on workerd</p>
    </div>
  );
}
