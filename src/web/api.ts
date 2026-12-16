import type {
  ApiErrorBody,
  AuthSessionResponse,
  LogoutResponse,
  PasswordChangeResponse,
  SetupStatusResponse,
} from "../shared/api";
import type {
  PasswordChangeFormValues,
  SetupFormValues,
  SignInFormValues,
} from "../shared/validation";

/** Structured API error with machine-readable code and optional field messages. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string> | undefined;

  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init, headers });
  } catch {
    throw new ApiRequestError(
      0,
      "network_error",
      "Could not reach the server. Check your connection and try again.",
    );
  }

  const text = await response.text();
  let payload: unknown;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    const errorBody = payload as ApiErrorBody | undefined;
    const code =
      typeof errorBody?.error?.code === "string" ? errorBody.error.code : "unexpected_error";
    const message =
      typeof errorBody?.error?.message === "string"
        ? errorBody.error.message
        : `The server returned HTTP ${response.status}.`;
    const fields =
      errorBody?.error?.fields !== undefined && typeof errorBody.error.fields === "object"
        ? errorBody.error.fields
        : undefined;
    throw new ApiRequestError(response.status, code, message, fields);
  }

  if (payload === undefined) {
    throw new ApiRequestError(
      response.status,
      "invalid_response",
      "The server returned an unexpected response.",
    );
  }
  return payload as T;
}

/** GET /api/setup — whether first-run setup is still required. */
export function fetchSetupStatus(signal?: AbortSignal): Promise<SetupStatusResponse> {
  return requestJson<SetupStatusResponse>("/api/setup", { method: "GET", signal });
}

/** POST /api/setup — completes first-run setup and signs the first Admin in. */
export function submitSetup(values: SetupFormValues): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/setup", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** POST /api/auth/login — signs in with email and password and starts a fresh session. */
export function signIn(values: SignInFormValues): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** POST /api/auth/logout — revokes the current session and clears the cookie. */
export function signOut(): Promise<LogoutResponse> {
  return requestJson<LogoutResponse>("/api/auth/logout", { method: "POST" });
}

/** PATCH /api/auth/me — updates the signed-in User's display name. */
export function updateDisplayName(displayName: string): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/auth/me", {
    method: "PATCH",
    body: JSON.stringify({ displayName }),
  });
}

/** POST /api/auth/me/password — changes the signed-in User's password. */
export function changePassword(values: PasswordChangeFormValues): Promise<PasswordChangeResponse> {
  return requestJson<PasswordChangeResponse>("/api/auth/me/password", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** GET /api/auth/me — returns null when there is no active session. */
export async function fetchSession(signal?: AbortSignal): Promise<AuthSessionResponse | null> {
  try {
    return await requestJson<AuthSessionResponse>("/api/auth/me", { method: "GET", signal });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      return null;
    }
    throw error;
  }
}
