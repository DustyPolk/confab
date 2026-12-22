import { useEffect, useState, type ComponentType } from "react";

import { LoadingNote, useConnection } from "./connection";

export interface LaterScreen<Props> {
  (props: Props): React.JSX.Element;
  /** Loads the code, so that the screen shows without a wait. Rejects when it can't. */
  load(): Promise<void>;
}

/**
 * A screen whose code is not part of what Confab starts with. Once loaded it shows
 * at once: React's own `lazy` would show its fallback for a moment even then.
 */
export function laterScreen<Props extends object>(
  importScreen: () => Promise<ComponentType<Props>>,
): LaterScreen<Props> {
  let Screen: ComponentType<Props> | null = null;
  let loading: Promise<void> | null = null;

  function load(): Promise<void> {
    loading ??= importScreen().then(
      (component) => {
        Screen = component;
      },
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
    return loading;
  }

  function Later(props: Props): React.JSX.Element {
    const { serverReached } = useConnection();
    const [state, setState] = useState<"loading" | "loaded" | "failed">(
      Screen === null ? "loading" : "loaded",
    );

    useEffect(() => {
      if (Screen !== null) {
        setState("loaded");
        return undefined;
      }
      let current = true;
      setState("loading");
      load().then(
        () => current && setState("loaded"),
        () => current && setState("failed"),
      );
      return () => {
        current = false;
      };
    }, [serverReached]);

    if (Screen !== null) {
      return <Screen {...props} />;
    }
    if (state === "failed") {
      // Reloading also helps when the server has a newer build, without this one's files.
      return (
        <div className="conversation-empty">
          <div className="alert alert--error" role="alert">
            This page could not be loaded.
          </div>
          <button
            className="button button--primary"
            type="button"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      );
    }
    return (
      <div className="conversation-empty">
        <LoadingNote>Loading…</LoadingNote>
      </div>
    );
  }

  return Object.assign(Later, { load });
}
