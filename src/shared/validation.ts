/**
 * Pure validation helpers shared by the Worker (server authority) and the web
 * client (inline feedback). Limits come from the product spec.
 */

export const WORKSPACE_NAME_MIN_LENGTH = 1;
export const WORKSPACE_NAME_MAX_LENGTH = 80;
export const DISPLAY_NAME_MIN_LENGTH = 1;
export const DISPLAY_NAME_MAX_LENGTH = 80;
export const HANDLE_MIN_LENGTH = 2;
export const HANDLE_MAX_LENGTH = 32;
export const HANDLE_PATTERN = /^[a-z0-9_-]{2,32}$/;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
export const EMAIL_MAX_LENGTH = 254;

const EMAIL_LOCAL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; message: string };

function invalid<T>(message: string): ValidationResult<T> {
  return { ok: false, message };
}

/** Counts Unicode code points, matching SQLite's length() for TEXT. */
function characterLength(value: string): number {
  return Array.from(value).length;
}

function hasControlCharacters(value: string): boolean {
  return CONTROL_CHARACTER_PATTERN.test(value);
}

/** Workspace name: 1-80 characters after trimming surrounding whitespace. */
export function validateWorkspaceName(raw: string): ValidationResult<string> {
  const value = raw.trim();
  if (value.length === 0) {
    return invalid("Workspace name is required.");
  }
  if (hasControlCharacters(value)) {
    return invalid("Workspace name must not contain control characters.");
  }
  if (characterLength(value) > WORKSPACE_NAME_MAX_LENGTH) {
    return invalid(`Workspace name must be ${WORKSPACE_NAME_MAX_LENGTH} characters or fewer.`);
  }
  return { ok: true, value };
}

/** Display name: 1-80 characters, non-unique, trimmed; internal spacing is kept. */
export function validateDisplayName(raw: string): ValidationResult<string> {
  const value = raw.trim();
  if (value.length === 0) {
    return invalid("Display name is required.");
  }
  if (hasControlCharacters(value)) {
    return invalid("Display name must not contain control characters.");
  }
  if (characterLength(value) > DISPLAY_NAME_MAX_LENGTH) {
    return invalid(`Display name must be ${DISPLAY_NAME_MAX_LENGTH} characters or fewer.`);
  }
  return { ok: true, value };
}

/** Normalizes an email address to its trimmed lowercase form. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Email: a basic single-address shape, normalized lowercase, at most 254 characters. */
export function validateEmail(raw: string): ValidationResult<string> {
  const value = normalizeEmail(raw);
  if (value.length === 0) {
    return invalid("Email is required.");
  }
  if (value.length > EMAIL_MAX_LENGTH) {
    return invalid(`Email must be ${EMAIL_MAX_LENGTH} characters or fewer.`);
  }
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) {
    return invalid("Enter a valid email address.");
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (
    local.length > 64 ||
    !EMAIL_LOCAL_PATTERN.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  ) {
    return invalid("Enter a valid email address.");
  }
  const labels = domain.split(".");
  if (
    domain.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) => EMAIL_DOMAIN_LABEL_PATTERN.test(label))
  ) {
    return invalid("Enter a valid email address.");
  }
  return { ok: true, value };
}

/** Handle: 2-32 lowercase letters, digits, underscores, or hyphens; normalized lowercase. */
export function validateHandle(raw: string): ValidationResult<string> {
  const value = raw.trim();
  if (value.length === 0) {
    return invalid("Handle is required.");
  }
  if (!HANDLE_PATTERN.test(value)) {
    return invalid(
      `Handle must be ${HANDLE_MIN_LENGTH}-${HANDLE_MAX_LENGTH} characters using lowercase letters, digits, underscores, or hyphens.`,
    );
  }
  return { ok: true, value };
}

/** Password: 12-256 characters, no composition rules, never trimmed. */
export function validatePassword(raw: string): ValidationResult<string> {
  if (raw.length === 0) {
    return invalid("Password is required.");
  }
  const length = characterLength(raw);
  if (length < PASSWORD_MIN_LENGTH) {
    return invalid(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`);
  }
  if (length > PASSWORD_MAX_LENGTH) {
    return invalid(`Password must be ${PASSWORD_MAX_LENGTH} characters or fewer.`);
  }
  return { ok: true, value: raw };
}

export interface SetupFormValues {
  setupToken: string;
  workspaceName: string;
  email: string;
  handle: string;
  displayName: string;
  password: string;
}

export type SetupFieldErrors = Partial<Record<keyof SetupFormValues, string>>;

export type SetupValidationResult =
  | { ok: true; values: SetupFormValues }
  | { ok: false; fields: SetupFieldErrors };

function readStringField(raw: Record<string, unknown>, field: keyof SetupFormValues): string {
  const value = raw[field];
  return typeof value === "string" ? value : "";
}

/**
 * Validates the first-run setup form and returns normalized values or a map of
 * per-field error messages. Missing and non-string fields are treated as empty.
 * Error messages never echo submitted values.
 */
export function validateSetupInput(
  raw: Record<string, unknown> | SetupFormValues,
): SetupValidationResult {
  const fields: SetupFieldErrors = {};
  const record = raw as Record<string, unknown>;

  const setupToken = readStringField(record, "setupToken").trim();
  if (setupToken.length === 0) {
    fields.setupToken = "The setup token is required.";
  }

  const workspaceName = validateWorkspaceName(readStringField(record, "workspaceName"));
  if (!workspaceName.ok) {
    fields.workspaceName = workspaceName.message;
  }

  const email = validateEmail(readStringField(record, "email"));
  if (!email.ok) {
    fields.email = email.message;
  }

  const handle = validateHandle(readStringField(record, "handle"));
  if (!handle.ok) {
    fields.handle = handle.message;
  }

  const displayName = validateDisplayName(readStringField(record, "displayName"));
  if (!displayName.ok) {
    fields.displayName = displayName.message;
  }

  const password = validatePassword(readStringField(record, "password"));
  if (!password.ok) {
    fields.password = password.message;
  }

  if (
    setupToken.length > 0 &&
    workspaceName.ok &&
    email.ok &&
    handle.ok &&
    displayName.ok &&
    password.ok
  ) {
    return {
      ok: true,
      values: {
        setupToken,
        workspaceName: workspaceName.value,
        email: email.value,
        handle: handle.value,
        displayName: displayName.value,
        password: password.value,
      },
    };
  }

  return { ok: false, fields };
}
