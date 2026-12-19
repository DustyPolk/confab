import { describe, expect, it } from "vitest";

import { mayHaveReachedTheServer } from "../../src/web/request-outcome";
import { ApiRequestError } from "../../src/web/transport";

describe("mayHaveReachedTheServer", () => {
  it.each([
    ["a dropped connection", new ApiRequestError(0, "network_error", "Could not reach the server.")],
    ["a proxy's HTML 502", new ApiRequestError(502, "unexpected_error", "The server returned HTTP 502.")],
    ["a proxy's HTML 504", new ApiRequestError(504, "unexpected_error", "The server returned HTTP 504.")],
    ["an unreadable 2xx body", new ApiRequestError(201, "invalid_response", "The server returned an unexpected response.")],
    ["an error that is not an ApiRequestError", new TypeError("boom")],
  ])("is true for %s", (_label, error) => {
    expect(mayHaveReachedTheServer(error)).toBe(true);
  });

  it.each([
    ["a validation error", new ApiRequestError(400, "validation_error", "Enter a valid email address.")],
    ["a conflict", new ApiRequestError(409, "email_taken", "That email address is already in use.")],
    ["a rate limit", new ApiRequestError(429, "rate_limited", "Too many invite requests.")],
    ["the API's own 500", new ApiRequestError(500, "internal_error", "Internal server error")],
    ["an invalid mail configuration", new ApiRequestError(503, "configuration_error", "Email settings are invalid.")],
  ])("is false for %s", (_label, error) => {
    expect(mayHaveReachedTheServer(error)).toBe(false);
  });
});
