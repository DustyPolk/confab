/**
 * Pure validation helpers shared by the Worker (server authority) and the web
 * client (inline feedback). Limits come from the product spec.
 */
import {
  isNotificationPreferenceLevel,
  type ChannelVisibility,
  type MembershipStatus,
  type NotificationPreferenceLevel,
  type Role,
} from "./api";
import {
  ATTACHMENT_ID_MAX_LENGTH,
  ATTACHMENT_ID_PATTERN,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./attachments";
import { MAX_DM_RECIPIENTS } from "./dm";
import { pollQuestionProblem, validateNewPoll, type NewPoll } from "./polls";
import { isReservedMentionHandle } from "./mentions";
import { parseSecondStepCode, type SecondStepCode } from "./two-factor";

export const WORKSPACE_NAME_MIN_LENGTH = 1;
export const WORKSPACE_NAME_MAX_LENGTH = 80;
export const DISPLAY_NAME_MIN_LENGTH = 1;
export const DISPLAY_NAME_MAX_LENGTH = 80;
export const HANDLE_MIN_LENGTH = 2;
export const HANDLE_MAX_LENGTH = 32;
export const HANDLE_PATTERN = /^[a-z0-9_-]{2,32}$/;
export const CHANNEL_SLUG_MIN_LENGTH = 1;
export const CHANNEL_SLUG_MAX_LENGTH = 50;
export const CHANNEL_SLUG_PATTERN = /^[a-z0-9-]{1,50}$/;
export const CHANNEL_TOPIC_MAX_LENGTH = 250;
/** The fixed `#general` Channel slug; no other Channel may use it. */
export const RESERVED_CHANNEL_SLUG = "general";
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
export const EMAIL_MAX_LENGTH = 254;
export const MESSAGE_BODY_MAX_LENGTH = 10_000;
export const CLIENT_MESSAGE_ID_MAX_LENGTH = 128;
/** Client-generated idempotency keys are opaque, URL-safe, and bounded. */
export const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const EMAIL_LOCAL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const EMAIL_LOCAL_MAX_LENGTH = 64;
const DNS_NAME_MAX_LENGTH = 253;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; message: string };

function invalid<T>(message: string): ValidationResult<T> {
  return { ok: false, message };
}

/** Counts Unicode code points, matching SQLite's length() for TEXT. */
export function characterLength(value: string): number {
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

/**
 * A DNS host name: dot-separated letters-digits-hyphen labels whose last label
 * is not all digits, which also rules out IPv4 literals. The one definition
 * shared by account emails and the mail module's `SMTP_HOST`.
 */
export function isDnsName(value: string): boolean {
  if (value.length === 0 || value.length > DNS_NAME_MAX_LENGTH) {
    return false;
  }
  const labels = value.split(".");
  if (!labels.every((label) => EMAIL_DOMAIN_LABEL_PATTERN.test(label))) {
    return false;
  }
  return !EMAIL_NUMERIC_LABEL_PATTERN.test(labels[labels.length - 1] ?? "");
}

/**
 * Whether `value`, exactly as given, is one ASCII addr-spec with a dotted DNS
 * domain: dot-atom local part of at most 64 characters, no quoted forms, no
 * comments, no IP literals, no all-numeric top-level label. The account and
 * invite check and the mail module both use it, so every address the app
 * accepts is one the mail module can send to.
 */
export function isAddrSpec(value: string): boolean {
  if (value.length === 0 || value.length > EMAIL_MAX_LENGTH) {
    return false;
  }
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) {
    return false;
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  return (
    local.length <= EMAIL_LOCAL_MAX_LENGTH &&
    EMAIL_LOCAL_PATTERN.test(local) &&
    !local.startsWith(".") &&
    !local.endsWith(".") &&
    !local.includes("..") &&
    domain.includes(".") &&
    isDnsName(domain)
  );
}

/** Email: one mailable address, normalized lowercase, at most 254 characters. */
export function validateEmail(raw: string): ValidationResult<string> {
  const value = normalizeEmail(raw);
  if (value.length === 0) {
    return invalid("Email is required.");
  }
  if (value.length > EMAIL_MAX_LENGTH) {
    return invalid(`Email must be ${EMAIL_MAX_LENGTH} characters or fewer.`);
  }
  if (!isAddrSpec(value)) {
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

/**
 * A Handle for a new User: also not a word that mentions a whole Channel.
 * Someone who took one before keeps it.
 */
export function validateNewHandle(raw: string): ValidationResult<string> {
  const handle = validateHandle(raw);
  return handle.ok && isReservedMentionHandle(handle.value)
    ? invalid(`@${handle.value} mentions a whole channel. Choose another handle.`)
    : handle;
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

function readStringField<T extends string>(raw: Record<string, unknown>, field: T): string {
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

  const handle = validateNewHandle(readStringField(record, "handle"));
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

export interface SignInFormValues {
  email: string;
  password: string;
}

export type SignInFieldErrors = Partial<Record<keyof SignInFormValues | "code", string>>;

export type SignInValidationResult =
  | {
      ok: true;
      /** `code` is null when none was given. Whether one is needed only the server knows. */
      values: SignInFormValues & { code: SecondStepCode | null };
    }
  | { ok: false; fields: SignInFieldErrors };

/**
 * Validates the sign-in form. Email is normalized like account creation; the
 * password is only required to be present (never trimmed) so that wrong short
 * passwords are rejected by the credential check with the same generic failure
 * as every other bad credential, rather than leaking policy-driven differences.
 */
export function validateSignInInput(
  raw: Record<string, unknown> | (SignInFormValues & { code?: string }),
): SignInValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: SignInFieldErrors = {};

  const email = validateEmail(readStringField(record, "email"));
  if (!email.ok) {
    fields.email = email.message;
  }

  const password = readStringField(record, "password");
  if (password.length === 0) {
    fields.password = "Password is required.";
  }

  const code =
    record.code === undefined || record.code === null
      ? ({ ok: true, code: null } as const)
      : validateTwoFactorCode(record);
  if (!code.ok) {
    Object.assign(fields, code.fields);
  }

  if (email.ok && !fields.password && code.ok) {
    return { ok: true, values: { email: email.value, password, code: code.code } };
  }
  return { ok: false, fields };
}

export interface TwoFactorFormValues {
  password: string;
  code: string;
}

export type TwoFactorFieldErrors = Partial<Record<keyof TwoFactorFormValues, string>>;

const CODE_MESSAGE = "Enter the 6-digit code from your app, or a recovery code.";

/** Validates the password that turning two-factor sign-in on starts with. */
export function validateTwoFactorPassword(
  raw: Record<string, unknown>,
): { ok: true; password: string } | { ok: false; fields: TwoFactorFieldErrors } {
  const password = readStringField(raw, "password");
  return password.length === 0
    ? { ok: false, fields: { password: "Password is required." } }
    : { ok: true, password };
}

/** Validates the shape of a code, whichever kind. */
export function validateTwoFactorCode(
  raw: Record<string, unknown>,
): { ok: true; code: SecondStepCode } | { ok: false; fields: TwoFactorFieldErrors } {
  const code = parseSecondStepCode(raw.code);
  return code === null ? { ok: false, fields: { code: CODE_MESSAGE } } : { ok: true, code };
}

export interface ProfileUpdateFormValues {
  displayName: string;
}

export type ProfileUpdateField = "displayName" | "email" | "handle" | "password";
export type ProfileUpdateFieldErrors = Partial<Record<ProfileUpdateField, string>>;

export type ProfileUpdateValidationResult =
  | { ok: true; values: ProfileUpdateFormValues }
  | { ok: false; fields: ProfileUpdateFieldErrors };

/**
 * Validates a profile update. Only the display name is editable; attempts to
 * change the immutable Handle or email (or to set a password through this
 * endpoint) are rejected explicitly rather than silently ignored.
 */
export function validateProfileUpdateInput(
  raw: Record<string, unknown> | ProfileUpdateFormValues,
): ProfileUpdateValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: ProfileUpdateFieldErrors = {};

  if (record.email !== undefined) {
    fields.email = "Email cannot be changed after account creation.";
  }
  if (record.handle !== undefined) {
    fields.handle = "Handle cannot be changed after account creation.";
  }
  if (record.password !== undefined) {
    fields.password = "Change your password from the password change form.";
  }

  const displayName = validateDisplayName(readStringField(record, "displayName"));
  if (!displayName.ok) {
    fields.displayName = displayName.message;
  }

  if (displayName.ok && Object.keys(fields).length === 0) {
    return { ok: true, values: { displayName: displayName.value } };
  }
  return { ok: false, fields };
}

export interface PasswordChangeFormValues {
  currentPassword: string;
  newPassword: string;
}

export type PasswordChangeFieldErrors = Partial<Record<keyof PasswordChangeFormValues, string>>;

export type PasswordChangeValidationResult =
  | { ok: true; values: PasswordChangeFormValues }
  | { ok: false; fields: PasswordChangeFieldErrors };

/**
 * Validates a signed-in password change: the current password must be present
 * (it is verified against the stored hash by the server), and the new password
 * obeys the same 12-256 character rule as account creation. Passwords are
 * never trimmed.
 */
export function validatePasswordChangeInput(
  raw: Record<string, unknown> | PasswordChangeFormValues,
): PasswordChangeValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: PasswordChangeFieldErrors = {};

  const currentPassword = readStringField(record, "currentPassword");
  if (currentPassword.length === 0) {
    fields.currentPassword = "Current password is required.";
  }

  const newPassword = validatePassword(readStringField(record, "newPassword"));
  if (!newPassword.ok) {
    fields.newPassword = newPassword.message;
  }

  if (currentPassword.length > 0 && newPassword.ok) {
    return { ok: true, values: { currentPassword, newPassword: newPassword.value } };
  }
  return { ok: false, fields };
}

export interface CreateInviteFormValues {
  email: string;
}

export type CreateInviteFieldErrors = Partial<Record<keyof CreateInviteFormValues, string>>;

export type CreateInviteValidationResult =
  | { ok: true; values: CreateInviteFormValues }
  | { ok: false; fields: CreateInviteFieldErrors };

/**
 * Validates an Admin invite-creation form. The bound email is normalized like
 * every other account email; error messages never echo the submitted value.
 */
export function validateCreateInviteInput(
  raw: Record<string, unknown> | CreateInviteFormValues,
): CreateInviteValidationResult {
  const record = raw as Record<string, unknown>;
  const email = validateEmail(readStringField(record, "email"));
  if (!email.ok) {
    return { ok: false, fields: { email: email.message } };
  }
  return { ok: true, values: { email: email.value } };
}

export interface OneTimeTokenFormValues {
  token: string;
}

export type OneTimeTokenFieldErrors = Partial<Record<keyof OneTimeTokenFormValues, string>>;

export type OneTimeTokenValidationResult =
  | { ok: true; values: OneTimeTokenFormValues }
  | { ok: false; fields: OneTimeTokenFieldErrors };

/**
 * Validates a raw one-time token (Invite or password reset) submitted in a
 * POST body. Any non-empty token is accepted here and checked against stored
 * hashes by the server, so malformed guesses get the same generic failure as
 * unknown tokens.
 */
function validateOneTimeTokenInput(
  raw: Record<string, unknown> | OneTimeTokenFormValues,
  missingMessage: string,
): OneTimeTokenValidationResult {
  const record = raw as Record<string, unknown>;
  const token = readStringField(record, "token").trim();
  if (token.length === 0) {
    return { ok: false, fields: { token: missingMessage } };
  }
  return { ok: true, values: { token } };
}

export type InviteTokenFormValues = OneTimeTokenFormValues;
export type InviteTokenFieldErrors = OneTimeTokenFieldErrors;
export type InviteTokenValidationResult = OneTimeTokenValidationResult;

/** Validates a raw Invite token submitted in a POST body. */
export function validateInviteTokenInput(
  raw: Record<string, unknown> | InviteTokenFormValues,
): InviteTokenValidationResult {
  return validateOneTimeTokenInput(raw, "Invite token is required.");
}

export interface InviteAcceptFormValues {
  token: string;
  handle: string;
  displayName: string;
  password: string;
}

export type InviteAcceptField = keyof InviteAcceptFormValues | "email";

export type InviteAcceptFieldErrors = Partial<Record<InviteAcceptField, string>>;

export type InviteAcceptValidationResult =
  | { ok: true; values: InviteAcceptFormValues }
  | { ok: false; fields: InviteAcceptFieldErrors };

/**
 * Validates an invite-acceptance form: the raw token, the chosen Handle,
 * display name, and password. The email is bound by the invite and is never
 * accepted from the invitee; submitting one is rejected explicitly rather than
 * silently ignored. Error messages never echo submitted secrets.
 */
export function validateInviteAcceptInput(
  raw: Record<string, unknown> | InviteAcceptFormValues,
): InviteAcceptValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: InviteAcceptFieldErrors = {};

  if (record.email !== undefined) {
    fields.email = "Email is set by the invite and cannot be changed.";
  }

  const token = readStringField(record, "token").trim();
  if (token.length === 0) {
    fields.token = "Invite token is required.";
  }

  const handle = validateNewHandle(readStringField(record, "handle"));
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
    token.length > 0 &&
    handle.ok &&
    displayName.ok &&
    password.ok &&
    Object.keys(fields).length === 0
  ) {
    return {
      ok: true,
      values: {
        token,
        handle: handle.value,
        displayName: displayName.value,
        password: password.value,
      },
    };
  }

  return { ok: false, fields };
}

export interface WorkspaceUpdateFormValues {
  name: string;
}

export type WorkspaceUpdateFieldErrors = Partial<Record<keyof WorkspaceUpdateFormValues, string>>;

export type WorkspaceUpdateValidationResult =
  | { ok: true; values: WorkspaceUpdateFormValues }
  | { ok: false; fields: WorkspaceUpdateFieldErrors };

/**
 * Validates a Workspace rename request. Only the Workspace name is editable;
 * it uses the same 1-80 character rule as first-run setup. Error messages
 * never echo the submitted value.
 */
export function validateWorkspaceUpdateInput(
  raw: Record<string, unknown> | WorkspaceUpdateFormValues,
): WorkspaceUpdateValidationResult {
  const record = raw as Record<string, unknown>;
  const name = validateWorkspaceName(readStringField(record, "name"));
  if (!name.ok) {
    return { ok: false, fields: { name: name.message } };
  }
  return { ok: true, values: { name: name.value } };
}

/**
 * Normalizes a Channel slug candidate: surrounding whitespace is trimmed and
 * the value is lowercased, so uniqueness is case-insensitive.
 */
function normalizeChannelSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Channel slug: 1-50 lowercase letters, digits, or hyphens after
 * normalization. `general` is reserved for the fixed default Channel.
 */
export function validateChannelSlug(raw: string): ValidationResult<string> {
  const value = normalizeChannelSlug(raw);
  if (value.length === 0) {
    return invalid("Channel name is required.");
  }
  if (characterLength(value) > CHANNEL_SLUG_MAX_LENGTH) {
    return invalid(`Channel name must be ${CHANNEL_SLUG_MAX_LENGTH} characters or fewer.`);
  }
  if (!CHANNEL_SLUG_PATTERN.test(value)) {
    return invalid(
      `Channel name must be ${CHANNEL_SLUG_MIN_LENGTH}-${CHANNEL_SLUG_MAX_LENGTH} lowercase letters, digits, or hyphens.`,
    );
  }
  if (value === RESERVED_CHANNEL_SLUG) {
    return invalid("The name 'general' is reserved for the default Channel.");
  }
  return { ok: true, value };
}

export interface ChannelCreateFormValues {
  slug: string;
  visibility: ChannelVisibility;
}

export type ChannelCreateField =
  | "slug"
  | "visibility"
  | "name"
  | "isGeneral"
  | "topic"
  | "description"
  | "ownerId"
  | "owner"
  | "archived";

export type ChannelCreateFieldErrors = Partial<Record<ChannelCreateField, string>>;

export type ChannelCreateValidationResult =
  | { ok: true; values: ChannelCreateFormValues }
  | { ok: false; fields: ChannelCreateFieldErrors };

/**
 * Validates Channel creation: a unique lowercase slug and public/private
 * visibility only. Visibility is immutable, a new Channel has no topic and is
 * not archived, and there is no description, owner, or Channel-role control, so
 * attempts to supply those fields are rejected
 * explicitly rather than silently ignored. Error messages never echo submitted
 * values.
 */
export function validateCreateChannelInput(
  raw: Record<string, unknown> | ChannelCreateFormValues,
): ChannelCreateValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: ChannelCreateFieldErrors = {};

  if (record.name !== undefined) {
    fields.name = "Set the Channel name with the slug field.";
  }
  if (record.isGeneral !== undefined) {
    fields.isGeneral = "The #general Channel is fixed and cannot be created.";
  }
  if (record.topic !== undefined) {
    fields.topic = "A new Channel has no topic.";
  }
  if (record.description !== undefined) {
    fields.description = "Channels have no description.";
  }
  if (record.ownerId !== undefined) {
    fields.ownerId = "Channels have no owner.";
  }
  if (record.owner !== undefined) {
    fields.owner = "Channels have no owner.";
  }
  if (record.archived !== undefined) {
    fields.archived = "A new Channel cannot be archived.";
  }

  const slug = validateChannelSlug(readStringField(record, "slug"));
  if (!slug.ok) {
    fields.slug = slug.message;
  }

  const visibility = record.visibility;
  if (visibility !== "public" && visibility !== "private") {
    fields.visibility = "Visibility must be public or private.";
  }

  if (!slug.ok || Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return {
    ok: true,
    values: {
      slug: slug.value,
      visibility: visibility as ChannelVisibility,
    },
  };
}

export type RenameChannelValidationResult =
  | { ok: true; values: { slug: string } }
  | { ok: false; fields: Record<string, string> };

/** Validates a `PATCH /api/channels/:channelId/name` body: only `{ "slug": string }`. */
export function validateRenameChannelInput(
  raw: Record<string, unknown>,
): RenameChannelValidationResult {
  const fields: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (key !== "slug") {
      fields[key] = "Unsupported field.";
    }
  }
  const slug = validateChannelSlug(readStringField(raw, "slug"));
  if (!slug.ok) {
    fields.slug = slug.message;
  }
  return slug.ok && Object.keys(fields).length === 0
    ? { ok: true, values: { slug: slug.value } }
    : { ok: false, fields };
}

export interface UpdateChannelTopicFormValues {
  topic: string | null;
}

export type UpdateChannelTopicFieldErrors = Record<string, string>;

export type UpdateChannelTopicValidationResult =
  | { ok: true; values: UpdateChannelTopicFormValues }
  | { ok: false; fields: UpdateChannelTopicFieldErrors };

/**
 * Channel topic: optional human-readable text of 1-250 Unicode code points
 * after trimming; empty or whitespace-only strings normalize to `null`.
 */
export function validateChannelTopic(raw: string | null): ValidationResult<string | null> {
  if (raw === null) {
    return { ok: true, value: null };
  }
  const value = raw.trim();
  if (value.length === 0) {
    return { ok: true, value: null };
  }
  if (hasControlCharacters(value)) {
    return invalid("Channel topic must not contain control characters.");
  }
  if (characterLength(value) > CHANNEL_TOPIC_MAX_LENGTH) {
    return invalid(`Channel topic must be ${CHANNEL_TOPIC_MAX_LENGTH} characters or fewer.`);
  }
  return { ok: true, value };
}

/**
 * Validates a `PATCH /api/channels/:channelId/topic` body: accepts only
 * `{ "topic": string | null }`, rejects missing or wrong-typed `topic`, and
 * rejects any unknown fields without echoing submitted values.
 */
export function validateChannelTopicInput(
  raw: Record<string, unknown> | { topic?: unknown },
): UpdateChannelTopicValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: UpdateChannelTopicFieldErrors = {};

  for (const key of Object.keys(record)) {
    if (key !== "topic") {
      fields[key] = "Unsupported field.";
    }
  }

  if (!Object.hasOwn(record, "topic")) {
    fields.topic = "Channel topic field is required (use null or empty string to clear).";
    return { ok: false, fields };
  }

  const rawTopic = record.topic;
  if (rawTopic !== null && typeof rawTopic !== "string") {
    fields.topic = "Channel topic must be text or null.";
    return { ok: false, fields };
  }

  const validated = validateChannelTopic(rawTopic);
  if (!validated.ok) {
    fields.topic = validated.message;
  }

  if (!validated.ok || Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { topic: validated.value } };
}

export interface MessageIdFormValues {
  messageId: string;
}

export type MessageIdFieldErrors = Record<string, string>;

export type MessageIdValidationResult =
  | { ok: true; values: MessageIdFormValues }
  | { ok: false; fields: MessageIdFieldErrors };

/**
 * Validates a body that names one Message, to pin it or to mark it unread: accepts
 * only `{ "messageId": string }` (trimmed non-empty) and rejects unknown fields
 * without echoing submitted values.
 */
export function validateMessageIdInput(
  raw: Record<string, unknown> | { messageId?: unknown },
): MessageIdValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: MessageIdFieldErrors = {};

  for (const key of Object.keys(record)) {
    if (key !== "messageId") {
      fields[key] = "Unsupported field.";
    }
  }

  const messageId = readStringField(record, "messageId").trim();
  if (messageId.length === 0) {
    fields.messageId = "Message ID is required.";
  }

  if (Object.keys(fields).length > 0 || messageId.length === 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { messageId } };
}

export interface AddChannelMemberFormValues {
  userId: string;
}

export type AddChannelMemberField = "userId" | "role";

export type AddChannelMemberFieldErrors = Partial<Record<AddChannelMemberField, string>>;

export type AddChannelMemberValidationResult =
  | { ok: true; values: AddChannelMemberFormValues }
  | { ok: false; fields: AddChannelMemberFieldErrors };

/**
 * Validates adding an active Member to a Channel. Channels have no per-Channel
 * roles, so a submitted `role` field is rejected explicitly.
 */
export function validateAddChannelMemberInput(
  raw: Record<string, unknown> | AddChannelMemberFormValues,
): AddChannelMemberValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: AddChannelMemberFieldErrors = {};

  if (record.role !== undefined) {
    fields.role = "Channels have no per-Channel roles.";
  }

  const userId = readStringField(record, "userId").trim();
  if (userId.length === 0) {
    fields.userId = "Choose a Member to add.";
  }

  if (Object.keys(fields).length > 0 || userId.length === 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { userId } };
}

export interface MemberUpdateFormValues {
  role: Role | null;
  status: MembershipStatus | null;
}

export type MemberUpdateField =
  | "role"
  | "status"
  | "email"
  | "handle"
  | "displayName"
  | "password"
  | "update";

export type MemberUpdateFieldErrors = Partial<Record<MemberUpdateField, string>>;

export type MemberUpdateValidationResult =
  | { ok: true; values: MemberUpdateFormValues }
  | { ok: false; fields: MemberUpdateFieldErrors };

/**
 * Validates an Admin member-management update: role and/or status only.
 * Attempts to change User identity fields (email, Handle, display name) or to
 * set a password through this endpoint are rejected explicitly rather than
 * silently ignored. Role values are `admin`/`member`; status values are
 * `active`/`deactivated`.
 */
export function validateMemberUpdateInput(
  raw: Record<string, unknown> | { role?: unknown; status?: unknown },
): MemberUpdateValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: MemberUpdateFieldErrors = {};

  if (record.email !== undefined) {
    fields.email = "Email cannot be changed after account creation.";
  }
  if (record.handle !== undefined) {
    fields.handle = "Handle cannot be changed after account creation.";
  }
  if (record.displayName !== undefined) {
    fields.displayName = "Display names are managed by the User.";
  }
  if (record.password !== undefined) {
    fields.password = "Use a password-reset link to change a Member's password.";
  }

  let role: Role | null = null;
  let status: MembershipStatus | null = null;
  const hasRole = record.role !== undefined;
  const hasStatus = record.status !== undefined;

  if (hasRole) {
    if (record.role === "admin" || record.role === "member") {
      role = record.role;
    } else {
      fields.role = "Role must be admin or member.";
    }
  }
  if (hasStatus) {
    if (record.status === "active" || record.status === "deactivated") {
      status = record.status;
    } else {
      fields.status = "Status must be active or deactivated.";
    }
  }
  if (!hasRole && !hasStatus) {
    fields.update = "Provide a role and/or status to update.";
  }

  if (Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { role, status } };
}

export type ResetTokenFormValues = OneTimeTokenFormValues;
export type ResetTokenFieldErrors = OneTimeTokenFieldErrors;
export type ResetTokenValidationResult = OneTimeTokenValidationResult;

/** Validates a raw password-reset token submitted in a POST body. */
export function validateResetTokenInput(
  raw: Record<string, unknown> | ResetTokenFormValues,
): ResetTokenValidationResult {
  return validateOneTimeTokenInput(raw, "Reset token is required.");
}

export interface PasswordResetAcceptFormValues {
  token: string;
  password: string;
}

export type PasswordResetAcceptField =
  | keyof PasswordResetAcceptFormValues
  | "email"
  | "handle"
  | "displayName";

export type PasswordResetAcceptFieldErrors = Partial<Record<PasswordResetAcceptField, string>>;

export type PasswordResetAcceptValidationResult =
  | { ok: true; values: PasswordResetAcceptFormValues }
  | { ok: false; fields: PasswordResetAcceptFieldErrors };

/**
 * Validates a password-reset acceptance form: the raw token and the new
 * password (the same 12-256 character rule as account creation, never
 * trimmed). Email, Handle, and display name are not changeable through a
 * password reset and are rejected explicitly if supplied. Error messages never
 * echo submitted secrets.
 */
export function validatePasswordResetAcceptInput(
  raw: Record<string, unknown> | PasswordResetAcceptFormValues,
): PasswordResetAcceptValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: PasswordResetAcceptFieldErrors = {};

  if (record.email !== undefined) {
    fields.email = "Email cannot be changed with a password reset.";
  }
  if (record.handle !== undefined) {
    fields.handle = "Handle cannot be changed with a password reset.";
  }
  if (record.displayName !== undefined) {
    fields.displayName = "Display name cannot be changed with a password reset.";
  }

  const token = readStringField(record, "token").trim();
  if (token.length === 0) {
    fields.token = "Reset token is required.";
  }

  const password = validatePassword(readStringField(record, "password"));
  if (!password.ok) {
    fields.password = password.message;
  }

  if (token.length > 0 && password.ok && Object.keys(fields).length === 0) {
    return { ok: true, values: { token, password: password.value } };
  }
  return { ok: false, fields };
}

function messageBodyTooLongMessage(): string {
  return `Message must be ${MESSAGE_BODY_MAX_LENGTH.toLocaleString("en-US")} characters or fewer.`;
}

function messageBodyTooLong(): ValidationResult<string> {
  return invalid(messageBodyTooLongMessage());
}

/**
 * Message body: non-empty text of at most 10,000 Unicode code points. Raw
 * source text is preserved as typed (surrounding spaces and newlines are
 * meaningful for code and formatting). Empty/whitespace-only bodies are
 * allowed only when the Message carries at least one Attachment; use
 * `validateMessageComposition` for send and edit forms where that context is
 * known.
 */
export function validateMessageBody(raw: unknown): ValidationResult<string> {
  if (raw === undefined || raw === null) {
    return invalid("Enter a message.");
  }
  if (typeof raw !== "string") {
    return invalid("Message must be text.");
  }
  if (raw.trim().length === 0) {
    return invalid("Enter a message.");
  }
  if (characterLength(raw) > MESSAGE_BODY_MAX_LENGTH) {
    return messageBodyTooLong();
  }
  return { ok: true, value: raw };
}

/**
 * Validates a Message body in the context of how many Attachments the Message
 * carries. Text-only Messages require non-empty text; a Message with at least
 * one Attachment may have an empty or whitespace-only body (canonicalized to
 * the empty string so Attachment-only Messages store `body: ""`). Text bodies
 * preserve their raw source exactly. Used by the API send paths and by the
 * composer/edit forms, which know how many files are attached.
 */
export function validateMessageComposition(
  raw: unknown,
  attachmentCount: number,
): ValidationResult<string> {
  const hasAttachments = Number.isFinite(attachmentCount) && attachmentCount >= 1;
  if (raw === undefined && hasAttachments) {
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return validateMessageBody(raw);
  }
  if (characterLength(raw) > MESSAGE_BODY_MAX_LENGTH) {
    return messageBodyTooLong();
  }
  if (raw.trim().length === 0) {
    return hasAttachments ? { ok: true, value: "" } : invalid("Enter a message.");
  }
  return { ok: true, value: raw };
}

/**
 * Validates the ordered Attachment ID list for a send: absent/null means no
 * Attachments; otherwise an array of 1-10 unique opaque IDs. Malformed entries
 * are rejected without echoing submitted values.
 */
export function validateAttachmentIds(raw: unknown): ValidationResult<string[]> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return invalid("Attachment IDs must be a list.");
  }
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return invalid(`You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > ATTACHMENT_ID_MAX_LENGTH ||
      !ATTACHMENT_ID_PATTERN.test(entry)
    ) {
      return invalid("One or more Attachment IDs are invalid.");
    }
    if (seen.has(entry)) {
      return invalid("Attachment IDs must be unique.");
    }
    seen.add(entry);
    ids.push(entry);
  }
  return { ok: true, value: ids };
}

/**
 * Client-generated idempotency key: required, 1-128 opaque URL-safe
 * characters. Keys are never trimmed or normalized so retries match exactly.
 */
export function validateClientMessageId(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string" || raw.length === 0) {
    return invalid("A client message ID is required.");
  }
  if (characterLength(raw) > CLIENT_MESSAGE_ID_MAX_LENGTH) {
    return invalid(
      `Client message ID must be ${CLIENT_MESSAGE_ID_MAX_LENGTH} characters or fewer.`,
    );
  }
  if (!CLIENT_MESSAGE_ID_PATTERN.test(raw)) {
    return invalid(
      "Client message ID may contain only letters, digits, dots, underscores, colons, and hyphens.",
    );
  }
  return { ok: true, value: raw };
}

export interface SendMessageFormValues {
  body: string;
  clientMessageId: string;
  /** Ordered pending Attachment IDs to claim atomically with this Message. */
  attachmentIds: string[];
  /** Only for a root Message in a Conversation that exists. */
  poll?: NewPoll;
}

export type SendMessageField =
  | keyof SendMessageFormValues
  | "rootMessageId"
  | "attachmentIds";

export type SendMessageFieldErrors = Partial<Record<SendMessageField, string>>;

export type SendMessageValidationResult =
  | { ok: true; values: SendMessageFormValues }
  | { ok: false; fields: SendMessageFieldErrors };

/**
 * Validates a root Message send: canonical body text, the sender's idempotency
 * key, and 0-10 ordered pending Attachment IDs. A body may be empty or
 * whitespace-only only when at least one Attachment is referenced. Replies are
 * sent through the Thread replies endpoint, so supplying `rootMessageId` here
 * is rejected explicitly rather than silently creating a root. Error messages
 * never echo submitted values.
 */
function validateMessageSend(
  raw: Record<string, unknown> | SendMessageFormValues,
  rootMessageIdError: string,
  takesPoll = false,
): SendMessageValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: SendMessageFieldErrors = {};

  if (record.rootMessageId !== undefined) {
    fields.rootMessageId = rootMessageIdError;
  }

  const attachmentIds = validateAttachmentIds(record.attachmentIds);
  if (!attachmentIds.ok) {
    fields.attachmentIds = attachmentIds.message;
  }
  const attachmentCount = attachmentIds.ok ? attachmentIds.value.length : 0;

  const body = validateMessageComposition(record.body, attachmentCount);
  if (!body.ok) {
    fields.body = body.message;
  }
  const clientMessageId = validateClientMessageId(record.clientMessageId);
  if (!clientMessageId.ok) {
    fields.clientMessageId = clientMessageId.message;
  }
  let poll: NewPoll | undefined;
  if (record.poll !== undefined) {
    const result = validateNewPoll(record.poll);
    if (!takesPoll) {
      fields.poll = "A Poll can only be sent to a Channel or a direct message that exists.";
    } else if (attachmentCount > 0) {
      fields.poll = "A Poll can’t have files.";
    } else if (!result.ok) {
      fields.poll = result.message;
    } else {
      poll = result.poll;
    }
    const problem = body.ok ? pollQuestionProblem(body.value) : null;
    if (problem !== null) {
      fields.body = problem;
    }
  }

  if (!body.ok || !clientMessageId.ok || !attachmentIds.ok || Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return {
    ok: true,
    values: {
      body: body.value,
      clientMessageId: clientMessageId.value,
      attachmentIds: attachmentIds.value,
      ...(poll === undefined ? {} : { poll }),
    },
  };
}

export function validateSendMessageInput(
  raw: Record<string, unknown> | SendMessageFormValues,
  { takesPoll = false } = {},
): SendMessageValidationResult {
  return validateMessageSend(
    raw,
    "Thread replies are sent through the Thread replies endpoint.",
    takesPoll,
  );
}

export type SendReplyField = SendMessageField;
export type SendReplyFieldErrors = Partial<Record<SendReplyField, string>>;
export type SendReplyValidationResult =
  | { ok: true; values: SendMessageFormValues }
  | { ok: false; fields: SendReplyFieldErrors };

/**
 * Validates a Reply send: the same body, Attachment-ID, and client idempotency
 * key rules as a root Message (including Attachment-only Replies). The Thread
 * root is addressed by the route, so supplying `rootMessageId` in the body is
 * rejected explicitly. Error messages never echo submitted values.
 */
export function validateSendReplyInput(
  raw: Record<string, unknown> | SendMessageFormValues,
): SendReplyValidationResult {
  return validateMessageSend(
    raw,
    "The thread root is set by the replies route and cannot be changed in the body.",
  );
}

export interface EditMessageFormValues {
  body: string;
}

export type EditMessageFieldErrors = Record<string, string>;

export type EditMessageValidationResult =
  | { ok: true; values: EditMessageFormValues }
  | { ok: false; fields: EditMessageFieldErrors };

/**
 * Validates a Message edit. An edit overwrites only the body; Message identity,
 * sequence, author, Conversation, Thread relation, Attachments, and timestamps
 * are not client-editable, so every field other than `body` is rejected
 * explicitly rather than silently ignored. The body is limited to 10,000 code
 * points; empty or whitespace-only bodies are syntactically accepted here (and
 * canonicalized to `""`) because the route cannot know whether the Message has
 * Attachments: the Workspace DO allows an empty edit only for Messages that
 * already carry at least one Attachment. Edits keep no revision history. Error
 * messages never echo submitted values.
 */
export function validateEditMessageInput(
  raw: Record<string, unknown> | EditMessageFormValues,
): EditMessageValidationResult {
  const record = raw as Record<string, unknown>;
  const errors = new Map<string, string>();

  for (const key of Object.keys(record)) {
    if (key !== "body") {
      errors.set(key, "Only the Message body can be edited.");
    }
  }

  let bodyValue = "";
  const rawBody = record.body;
  if (rawBody === undefined || rawBody === null) {
    errors.set("body", "Enter a message.");
  } else if (typeof rawBody !== "string") {
    errors.set("body", "Message must be text.");
  } else if (characterLength(rawBody) > MESSAGE_BODY_MAX_LENGTH) {
    errors.set("body", messageBodyTooLongMessage());
  } else {
    // Whitespace-only edits are canonicalized to the empty string; the DO
    // rejects them unless the Message has at least one Attachment.
    bodyValue = rawBody.trim().length === 0 ? "" : rawBody;
  }

  if (errors.size > 0) {
    // Object.fromEntries defines own properties (including unusual keys such as
    // "__proto__") without mutating a prototype or echoing submitted values.
    return { ok: false, fields: Object.fromEntries(errors) };
  }
  return { ok: true, values: { body: bodyValue } };
}

const GROUP_DIRECT_MESSAGE_FIELDS = [
  "recipientUserIds",
  "participantIds",
  "participantUserIds",
  "participants",
  "isGroup",
  "group",
  "groupDm",
] as const;

export type DirectMessageSendField =
  | SendMessageField
  | "recipientUserId"
  | (typeof GROUP_DIRECT_MESSAGE_FIELDS)[number];

export type DirectMessageSendFieldErrors = Partial<Record<DirectMessageSendField, string>>;

export type DirectMessageSendValidationResult =
  | { ok: true; values: SendMessageFormValues }
  | { ok: false; fields: DirectMessageSendFieldErrors };

/**
 * Validates a 1:1 DM send: the same body, Attachment-ID, and client
 * idempotency key rules as a root Message (including Attachment-only first
 * Messages), plus explicit rejection of a body `recipientUserId` and group-DM
 * request fields. The recipient is addressed by the route, never by the body.
 */
export function validateSendDirectMessageInput(
  raw: Record<string, unknown> | SendMessageFormValues,
): DirectMessageSendValidationResult {
  const record = raw as Record<string, unknown>;
  const fields: DirectMessageSendFieldErrors = {};
  if (record.recipientUserId !== undefined) {
    fields.recipientUserId = "The recipient is set by the DM route and cannot be changed in the body.";
  }
  for (const field of GROUP_DIRECT_MESSAGE_FIELDS) {
    if (record[field] !== undefined) {
      fields[field] = "This route is for one person. Use /api/group-dms/messages for a group.";
    }
  }
  const message = validateSendMessageInput(record);
  if (!message.ok) {
    Object.assign(fields, message.fields);
  }
  if (!message.ok || Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: message.values };
}

export type GroupMessageSendValidationResult =
  | { ok: true; values: SendMessageFormValues & { recipientUserIds: string[] } }
  | { ok: false; fields: Partial<Record<SendMessageField | "recipientUserIds", string>> };

/**
 * Validates a group DM send: 2 to 8 distinct `recipientUserIds`, without the sender, and
 * otherwise the rules of a root Message. One recipient belongs on the 1:1 route, so that
 * the same two people can't have two DMs.
 */
export function validateSendGroupMessageInput(
  raw: Record<string, unknown>,
): GroupMessageSendValidationResult {
  const { recipientUserIds, ...rest } = raw;
  const message = validateSendMessageInput(rest);
  const recipients =
    Array.isArray(recipientUserIds) &&
    recipientUserIds.every((id): id is string => typeof id === "string" && id.length > 0)
      ? recipientUserIds
      : null;
  if (
    recipients === null ||
    recipients.length < 2 ||
    recipients.length > MAX_DM_RECIPIENTS ||
    new Set(recipients).size !== recipients.length
  ) {
    return {
      ok: false,
      fields: {
        ...(message.ok ? {} : message.fields),
        recipientUserIds: `Choose 2 to ${MAX_DM_RECIPIENTS} different people.`,
      },
    };
  }
  return message.ok
    ? { ok: true, values: { ...message.values, recipientUserIds: recipients } }
    : message;
}

export interface ReadPositionFormValues {
  /**
   * Sequence to mark read, or null to advance to the newest Message in the
   * Conversation or Thread. The Worker caps it at the newest sequence and keeps
   * the stored position monotonic.
   */
  sequence: number | null;
  /** The newest `readRevision` the sender knew, or null when it knew none. */
  seenRevision: number | null;
}

export type ReadPositionFieldErrors = Record<string, string>;

export type ReadPositionValidationResult =
  | { ok: true; values: ReadPositionFormValues }
  | { ok: false; fields: ReadPositionFieldErrors };

/**
 * Validates a read-position submission for `POST /api/conversations/:id/read`
 * and `POST /api/conversations/:id/threads/:rootMessageId/read`. The body is
 * either `{}` (advance to the newest Message) or `{ "sequence": <integer> }`
 * where the integer is a non-negative safe integer; older or already-read
 * sequences are accepted and become safe no-ops in the Workspace DO. `seenRevision`
 * is the newest `readRevision` the sender knew, in the same form. Every
 * other field is rejected explicitly so a Member can never submit another
 * User's position or target another Conversation from the body. Error
 * messages never echo submitted values.
 */
export function validateReadPositionInput(
  raw: Record<string, unknown> | ReadPositionFormValues,
): ReadPositionValidationResult {
  const record = raw as Record<string, unknown>;
  const errors = new Map<string, string>();

  for (const key of Object.keys(record)) {
    if (key !== "sequence" && key !== "seenRevision") {
      errors.set(key, "Only a read sequence and the revision seen can be submitted.");
    }
  }

  const readInteger = (key: "sequence" | "seenRevision", label: string): number | null => {
    const value = record[key];
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      errors.set(key, `${label} must be a non-negative integer.`);
      return null;
    }
    return value;
  };
  const sequence = readInteger("sequence", "Sequence");
  const seenRevision = readInteger("seenRevision", "Revision");

  if (errors.size > 0) {
    // Object.fromEntries defines own properties (including unusual keys) without
    // mutating a prototype or echoing submitted values.
    return { ok: false, fields: Object.fromEntries(errors) };
  }
  return { ok: true, values: { sequence, seenRevision } };
}

export interface NotificationPreferenceFormValues {
  level: NotificationPreferenceLevel;
}

export type NotificationPreferenceFieldErrors = Record<string, string>;

export type NotificationPreferenceValidationResult =
  | { ok: true; values: NotificationPreferenceFormValues }
  | { ok: false; fields: NotificationPreferenceFieldErrors };

/**
 * Validates `PUT /api/conversations/:conversationId/notifications`: requires
 * `{ "level": "all" | "mentions" | "muted" }` and rejects extra fields so a
 * caller cannot attempt to override another User or Conversation from the body.
 */
export function validateNotificationPreferenceInput(
  raw: Record<string, unknown> | NotificationPreferenceFormValues,
): NotificationPreferenceValidationResult {
  const record = raw as Record<string, unknown>;
  const errors = new Map<string, string>();

  for (const key of Object.keys(record)) {
    if (key !== "level") {
      errors.set(key, "Only a notification preference level can be submitted.");
    }
  }

  const rawLevel = record.level;
  if (!isNotificationPreferenceLevel(rawLevel)) {
    errors.set("level", 'Notification preference must be "all", "mentions", or "muted".');
  }

  if (errors.size > 0) {
    return { ok: false, fields: Object.fromEntries(errors) };
  }
  return { ok: true, values: { level: rawLevel as NotificationPreferenceLevel } };
}
