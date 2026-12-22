/** What the Device copy holds. The limits are in docs/security-model.md ("The Device copy"). */
import type {
  AuthSessionResponse,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
} from "../shared/api";

export const MAX_KEPT_CONVERSATIONS = 30;
export const MAX_KEPT_MESSAGES = 50;

/** What the shell shows: who is signed in, and the sidebar. */
export interface SavedShell {
  readonly session: AuthSessionResponse;
  readonly conversations: readonly ConversationSummary[];
  /** When the server was asked for the list. */
  readonly refreshedAt: number;
}

export interface SavedConversation {
  readonly id: string;
  /** The newest Messages, oldest first. */
  readonly messages: readonly Message[];
  readonly hasOlder: boolean;
  readonly latestSequence: number;
  /** The Channel's members; null for a DM, or when they were not loaded. */
  readonly members: readonly MemberDirectoryEntry[] | null;
  /** When the server was asked for these Messages. */
  readonly refreshedAt: number;
  readonly openedAt: number;
}
