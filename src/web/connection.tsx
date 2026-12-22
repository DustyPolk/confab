import { createContext, useContext, type ReactNode } from "react";

export interface Connection {
  /** The server said who is signed in. Until then the screen comes from the Device copy. */
  readonly opened: boolean;
  /**
   * False while the Device copy is on screen and the server can't be reached. What
   * needs the server is then shown but not offered.
   */
  readonly serverReached: boolean;
}

const ConnectionContext = createContext<Connection>({ opened: true, serverReached: true });

export const ConnectionProvider = ConnectionContext.Provider;

export function useConnection(): Connection {
  return useContext(ConnectionContext);
}

/** Says that something loads, or that it can't be shown without the server. */
export function LoadingNote({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}): React.JSX.Element {
  const { serverReached } = useConnection();
  return (
    <p className={`muted${className === undefined ? "" : ` ${className}`}`} role="status">
      {serverReached
        ? children
        : "This is not kept on this device. It shows as soon as Confab is connected again."}
    </p>
  );
}

/** A screen of which nothing is kept. It stays mounted, so nothing typed there is lost. */
export function NeedsServer({ children }: { children: ReactNode }): React.JSX.Element {
  const { serverReached } = useConnection();
  return (
    <>
      {serverReached ? null : (
        <div className="conversation-empty" data-testid="needs-server">
          <LoadingNote>{null}</LoadingNote>
        </div>
      )}
      <div style={{ display: serverReached ? "contents" : "none" }}>{children}</div>
    </>
  );
}
