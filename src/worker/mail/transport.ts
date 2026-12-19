import { connect } from "cloudflare:sockets";

import type { SmtpConnector } from "./smtp";

/**
 * Opens a TCP socket through workerd. The host is passed by name, never by
 * address: `connect()` ignores `expectedServerHostname`, so the certificate
 * can only be checked against the name that was dialed.
 */
export const workerdConnector: SmtpConnector = ({ host, port, security }) =>
  connect(
    { hostname: host, port },
    { secureTransport: security === "tls" ? "on" : "starttls", allowHalfOpen: false },
  );
