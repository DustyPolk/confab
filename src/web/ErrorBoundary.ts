import { Component, createElement, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
}

/** Fallback shown when a render error escapes the whole SPA. */
export function CrashPanel(): React.JSX.Element {
  return createElement(
    "div",
    { className: "auth-layout" },
    createElement(
      "main",
      { className: "auth-card auth-card--narrow" },
      createElement("p", { className: "eyebrow" }, "Team Chat"),
      createElement("h1", null, "Something went wrong"),
      createElement(
        "div",
        { className: "alert alert--error", role: "alert" },
        "Team Chat hit an unexpected error. Reloading usually fixes it.",
      ),
      createElement(
        "button",
        {
          className: "button button--primary",
          type: "button",
          onClick: () => {
            (globalThis as { location?: { reload(): void } }).location?.reload();
          },
        },
        "Reload",
      ),
    ),
  );
}

/** Top-level boundary so a render error shows a recovery panel instead of a blank page. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Unhandled render error", error, info.componentStack);
  }

  override render(): ReactNode {
    return this.state.failed ? createElement(CrashPanel) : this.props.children;
  }
}
