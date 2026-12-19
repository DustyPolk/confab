import { ApiRequestError } from "./transport";

/**
 * True when a failed request may still have changed something on the server: no
 * answer reached the page (a dropped connection, or a proxy that gave up first),
 * the answer was not the API's, or a 2xx body could not be read. A clear API
 * error (4xx or a JSON 5xx) means the server refused the request, so nothing was
 * created and the Admin can simply try again.
 */
export function mayHaveReachedTheServer(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) {
    return true;
  }
  return (
    error.status === 0 ||
    error.code === "invalid_response" ||
    (error.status >= 500 && error.code === "unexpected_error")
  );
}
