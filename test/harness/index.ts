import { buildApp, ensureBuilt, isBuilt } from "./build";
import {
  startApp,
  resolveWorkerdBinary,
  AppStartupError,
  type AppLogs,
  type LogStreamName,
  type RunningApp,
  type StartAppOptions,
} from "./app";
import {
  CookieJar,
  HttpClient,
  HttpResponse,
  isCookieExpired,
  parseSetCookie,
  type HttpClientOptions,
  type ParsedSetCookie,
  type RequestOptions,
} from "./http";
import {
  uniqueChannelSlug,
  uniqueDisplayName,
  uniqueEmail,
  uniqueHandle,
  uniqueId,
  uniquePassword,
  uniqueWorkspaceName,
} from "./ids";
import { LogCapture, LogTimeoutError, type WaitForLogOptions } from "./logs";
import { PROJECT_ROOT } from "./paths";
import { PollTimeoutError, pollUntil, type PollOptions } from "./poll";
import {
  completeFirstRunSetup,
  waitForSetupInfo,
  type CompletedSetup,
  type SetupInfo,
  type SetupInput,
} from "./setup";
import {
  AppWebSocket,
  WebSocketUpgradeError,
  connectWebSocket,
  resolveWebSocketUrl,
  type WaitForMessageOptions,
  type WsConnectOptions,
} from "./ws";

export {
  AppStartupError,
  AppWebSocket,
  buildApp,
  completeFirstRunSetup,
  connectWebSocket,
  CookieJar,
  ensureBuilt,
  HttpClient,
  HttpResponse,
  isBuilt,
  isCookieExpired,
  LogCapture,
  LogTimeoutError,
  parseSetCookie,
  PollTimeoutError,
  pollUntil,
  PROJECT_ROOT,
  resolveWebSocketUrl,
  resolveWorkerdBinary,
  startApp,
  uniqueChannelSlug,
  uniqueDisplayName,
  uniqueEmail,
  uniqueHandle,
  uniqueId,
  uniquePassword,
  uniqueWorkspaceName,
  waitForSetupInfo,
  WebSocketUpgradeError,
};

export type {
  AppLogs,
  CompletedSetup,
  HttpClientOptions,
  LogStreamName,
  ParsedSetCookie,
  PollOptions,
  RequestOptions,
  RunningApp,
  SetupInfo,
  SetupInput,
  StartAppOptions,
  WaitForLogOptions,
  WaitForMessageOptions,
  WsConnectOptions,
};
