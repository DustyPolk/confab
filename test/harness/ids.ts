import { randomBytes } from "node:crypto";

let sequence = 0;

function nextSequence(): string {
  sequence += 1;
  return sequence.toString(36);
}

function randomHex(bytes = 4): string {
  return randomBytes(bytes).toString("hex");
}

/** Unique identifier for tests, safe as a URL segment or database ID. */
export function uniqueId(prefix = "id"): string {
  return `${prefix}-${randomHex(4)}-${nextSequence()}`;
}

function sanitizeToken(input: string, fallback: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 18);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Unique Handle matching the Workspace rules (2-32 lowercase letters, digits, _ or -). */
export function uniqueHandle(prefix = "user"): string {
  return `${sanitizeToken(prefix, "user")}-${randomHex(3)}${nextSequence()}`;
}

/** Unique email bound to a generated handle. Uses the reserved .test TLD. */
export function uniqueEmail(prefix = "user"): string {
  return `${uniqueHandle(prefix)}@example.test`;
}

/** Unique display name (1-80 characters). */
export function uniqueDisplayName(prefix = "User"): string {
  return `${prefix} ${randomHex(3)}${nextSequence()}`;
}

/** Unique Channel slug matching the Workspace rules (1-50 lowercase letters, digits, -). */
export function uniqueChannelSlug(prefix = "channel"): string {
  const base = sanitizeToken(prefix, "channel").replace(/_/g, "-") || "channel";
  return `${base}-${randomHex(3)}${nextSequence()}`;
}

/** Unique Workspace name (1-80 characters). */
export function uniqueWorkspaceName(prefix = "Workspace"): string {
  return `${prefix} ${randomHex(3)}${nextSequence()}`;
}

/** Unique non-empty password satisfying the 12-character minimum. */
export function uniquePassword(prefix = "correct-horse"): string {
  return `${prefix}-${randomHex(6)}`;
}
