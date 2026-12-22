/**
 * What Confab remembers about the device of a session: a browser and a system
 * name out of the fixed sets below. The `User-Agent` header itself, with its
 * versions and models, is never stored or logged.
 */
export interface SessionDevice {
  readonly browser: string | null;
  readonly system: string | null;
}

/** First match wins: most browsers also claim to be Chrome and Safari. */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\b(?:OPR|OPT|Opera)\//, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|Chromium|CriOS)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
  // A Home Screen app on an iPhone or iPad does not name Safari.
  [/\b(?:iPhone|iPad)\b.*\bAppleWebKit\//, "Safari"],
];

/** First match wins: an iPhone also names Mac OS X, and Android also names Linux. */
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bMacintosh\b/, "Mac"],
  [/\bLinux\b/, "Linux"],
];

/** Longer headers are not from a browser; this bounds the matching work. */
const MAX_USER_AGENT_LENGTH = 1024;

function firstMatch(
  patterns: ReadonlyArray<readonly [RegExp, string]>,
  userAgent: string,
): string | null {
  return patterns.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
}

/** Names the browser and system that sent a request, each null when not recognized. */
export function readSessionDevice(request: Request): SessionDevice {
  const userAgent = (request.headers.get("user-agent") ?? "").slice(0, MAX_USER_AGENT_LENGTH);
  return { browser: firstMatch(BROWSERS, userAgent), system: firstMatch(SYSTEMS, userAgent) };
}
