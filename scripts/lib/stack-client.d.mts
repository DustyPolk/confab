// Type declarations for scripts/lib/stack-client.mjs, used by the TypeScript
// test suite. The runtime implementation is plain ESM so operational scripts
// run directly with Node without a build step.
import type { IncomingHttpHeaders } from "node:http";

export const AVATAR_CACHE_CONTROL: "private, max-age=31536000, immutable";
export const SANDBOX_CONTENT_SECURITY_POLICY: "default-src 'none'; sandbox";

export interface AvatarPalette {
  readonly top: readonly [number, number, number];
  readonly bottom: readonly [number, number, number];
  readonly accent: readonly [number, number, number];
}

export const DEFAULT_AVATAR_PALETTE: Readonly<AvatarPalette>;

export type LogInput =
  | string
  | { stdout?: string; stderr?: string; combined?: string }
  | null
  | undefined;

export function makeAvatarPng(palette?: AvatarPalette | null, size?: number): Buffer;
export function extractSetupTokenFromLogs(logInput: LogInput): string | null;
export function waitForSetupToken(
  readLogs: () => LogInput | Promise<LogInput>,
  options?: {
    timeoutMs?: number;
    intervalMs?: number;
    description?: string;
  },
): Promise<string>;
export function extractInviteToken(inviteUrl: string): string;
export function assertAvatarDownloadResponse(
  response: StackResponse,
  expectedBytes: Buffer | Uint8Array,
  options?: {
    label?: string;
    contentType?: string;
  },
): StackResponse;

export interface TlsPeerMetadata {
  authorized: boolean;
  authorizationError: string | Error | null;
  protocol: string | null;
  cert: {
    subject: unknown;
    issuer: unknown;
    validTo: string;
  } | null;
}

export interface StackClientOptions {
  baseUrl: string;
  connectHost?: string;
  connectPort?: number;
  ca?: string | Buffer;
  caPath?: string | null;
  servername?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
  cookies?: Map<string, string> | Record<string, string>;
}

export interface StackRequestOptions {
  json?: unknown;
  body?: Buffer | Uint8Array | string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  scheme?: "http" | "https";
  host?: string;
  port?: number;
  ca?: string | Buffer;
  caPath?: string | null;
  servername?: string;
  rejectUnauthorized?: boolean;
  sendCookies?: boolean;
  updateCookies?: boolean;
  sendOrigin?: boolean;
}

export class StackResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: IncomingHttpHeaders;
  readonly rawBody: Buffer;
  readonly text: string;
  readonly tls: TlsPeerMetadata | null;

  constructor(input: {
    status: number;
    headers: IncomingHttpHeaders;
    rawBody: Buffer;
    text: string;
    tls?: TlsPeerMetadata | null;
  });

  header(name: string): string | undefined;
  setCookies(): string[];
  json<T = any>(): T;
  assertStatus(expected: number | readonly number[], label?: string): this;
  assertOk(label?: string): this;
}

export class StackClient {
  readonly scheme: "http" | "https";
  readonly baseUrl: string;
  readonly origin: string;
  readonly hostHeader: string;
  readonly hostname: string;
  readonly connectHost: string;
  readonly connectPort: number;
  readonly cookies: Map<string, string>;

  constructor(input: string | StackClientOptions);

  fork(overrides?: Partial<StackClientOptions>): StackClient;
  cookieHeader(): string;
  hasCookie(name: string): boolean;
  hasSessionCookie(): boolean;
  getCookie(name: string): string | undefined;
  setCookie(name: string, value: string): void;
  clearCookies(): void;
  storeSetCookies(setCookieHeaders: readonly string[]): void;

  request(
    method: string,
    requestPath: string,
    options?: StackRequestOptions,
  ): Promise<StackResponse>;
  get(requestPath: string, options?: StackRequestOptions): Promise<StackResponse>;
  post(requestPath: string, options?: StackRequestOptions): Promise<StackResponse>;
  put(requestPath: string, options?: StackRequestOptions): Promise<StackResponse>;
  patch(requestPath: string, options?: StackRequestOptions): Promise<StackResponse>;
  delete(requestPath: string, options?: StackRequestOptions): Promise<StackResponse>;

  getHealth(options?: StackRequestOptions): Promise<any>;
  getSetupStatus(options?: StackRequestOptions): Promise<any>;
  setupWorkspace(input: {
    setupToken: string;
    workspaceName: string;
    email: string;
    handle: string;
    displayName: string;
    password: string;
  }): Promise<any>;
  signIn(input: { email: string; password: string }): Promise<any>;
  getMe(): Promise<any>;
  createInvite(input: { email: string }): Promise<{ inviteUrl: string; token: string; [key: string]: any }>;
  acceptInvite(input: {
    token: string;
    handle: string;
    displayName: string;
    password: string;
  }): Promise<any>;
  inviteAndAccept(input: {
    email: string;
    handle: string;
    displayName: string;
    password: string;
  }): Promise<{ client: StackClient; session: any; invite: { inviteUrl: string; token: string; [key: string]: any } }>;
  listAdminMembers(): Promise<any[]>;
  listChannels(): Promise<any[]>;
  getGeneralChannel(): Promise<any>;
  listConversations(): Promise<any[]>;
  createChannel(input: { slug: string; visibility?: "public" | "private" }): Promise<any>;
  joinChannel(channelId: string): Promise<any>;
  addChannelMember(
    channelId: string,
    userId: string,
    options?: { allowAlreadyMember?: boolean },
  ): Promise<any>;
  sendMessage(
    conversationId: string,
    input: {
      body: string;
      clientMessageId?: string;
      attachmentIds?: readonly string[];
      expectedStatus?: number | readonly number[];
    },
  ): Promise<any>;
  listMessages(
    conversationId: string,
    options?: {
      limit?: number;
      before?: string | number;
      after?: string | number;
      around?: string | number;
    },
  ): Promise<any>;
  deleteMessage(messageId: string): Promise<any>;
  sendReply(
    conversationId: string,
    rootMessageId: string,
    input: {
      body: string;
      clientMessageId?: string;
      attachmentIds?: readonly string[];
      expectedStatus?: number | readonly number[];
    },
  ): Promise<any>;
  getThread(conversationId: string, rootMessageId: string): Promise<any>;
  sendDm(
    participantUserId: string,
    input: {
      body: string;
      clientMessageId?: string;
      attachmentIds?: readonly string[];
      expectedStatus?: number | readonly number[];
    },
  ): Promise<any>;
  addReaction(messageId: string, emoji: string): Promise<any>;
  removeReaction(messageId: string, emoji: string): Promise<any>;
  markConversationRead(conversationId: string, options?: { sequence?: number }): Promise<any>;
  markThreadRead(
    conversationId: string,
    rootMessageId: string,
    options?: { sequence?: number },
  ): Promise<any>;
  listMentions(): Promise<any[]>;
  searchMessages(
    query: string,
    options?: { limit?: number; before?: string },
  ): Promise<any>;
  searchMessages(options: { q: string; limit?: number; before?: string }): Promise<any>;
  updateChannelTopic(channelId: string, topic: string | null): Promise<any>;
  listPins(conversationId: string): Promise<any[]>;
  pinMessage(
    conversationId: string,
    messageId: string,
    options?: { expectedStatus?: number | readonly number[] },
  ): Promise<any>;
  unpinMessage(conversationId: string, messageId: string): Promise<any>;
  setNotificationPreference(
    conversationId: string,
    level: "all" | "mentions" | "muted",
  ): Promise<{ conversationId: string; level: "all" | "mentions" | "muted" }>;
  uploadAttachment(input: {
    bytes: Buffer | Uint8Array;
    filename?: string;
    encodedFilename?: string;
    contentType?: string;
  }): Promise<any>;
  downloadAttachment(attachmentId: string, options?: StackRequestOptions): Promise<StackResponse>;
  uploadAvatar(bytes: Buffer | Uint8Array, options?: { contentType?: string }): Promise<any>;
  removeAvatar(): Promise<any>;
  downloadAvatar(avatarIdOrUrl: string, options?: StackRequestOptions): Promise<StackResponse>;
  addCustomEmoji(name: string, bytes: Buffer | Uint8Array): Promise<any>;
  removeCustomEmoji(emojiId: string): Promise<void>;
  listCustomEmoji(): Promise<any[]>;
  downloadCustomEmoji(emojiId: string, options?: StackRequestOptions): Promise<StackResponse>;
}

export function createStackClient(options: string | StackClientOptions): StackClient;
