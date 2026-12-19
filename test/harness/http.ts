export interface ParsedSetCookie {
  name: string;
  value: string;
  attributes: ReadonlyMap<string, string>;
  path?: string;
  domain?: string;
  expires?: Date;
  maxAge?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
}

/**
 * Parses one Set-Cookie header value into its name/value and attributes.
 * Returns null when the header is malformed or has no cookie name.
 */
export function parseSetCookie(header: string): ParsedSetCookie | null {
  const segments = header.split(";");
  const first = segments[0]?.trim() ?? "";
  const equals = first.indexOf("=");
  if (equals <= 0) {
    return null;
  }
  const name = first.slice(0, equals).trim();
  const value = first.slice(equals + 1).trim();
  if (name.length === 0) {
    return null;
  }

  const attributes = new Map<string, string>();
  for (const rawSegment of segments.slice(1)) {
    const segment = rawSegment.trim();
    if (segment.length === 0) {
      continue;
    }
    const attributeEquals = segment.indexOf("=");
    if (attributeEquals === -1) {
      attributes.set(segment.toLowerCase(), "");
    } else {
      attributes.set(
        segment.slice(0, attributeEquals).trim().toLowerCase(),
        segment.slice(attributeEquals + 1).trim(),
      );
    }
  }

  const rawMaxAge = attributes.get("max-age");
  const parsedMaxAge = rawMaxAge === undefined ? undefined : Number.parseInt(rawMaxAge, 10);
  const maxAge = parsedMaxAge !== undefined && Number.isFinite(parsedMaxAge) ? parsedMaxAge : undefined;

  const rawExpires = attributes.get("expires");
  const parsedExpires = rawExpires === undefined ? undefined : new Date(rawExpires);
  const expires =
    parsedExpires !== undefined && !Number.isNaN(parsedExpires.getTime()) ? parsedExpires : undefined;

  return {
    name,
    value,
    attributes,
    path: attributes.get("path"),
    domain: attributes.get("domain"),
    expires,
    maxAge,
    httpOnly: attributes.has("httponly"),
    secure: attributes.has("secure"),
    sameSite: attributes.get("samesite")?.toLowerCase(),
  };
}

export function isCookieExpired(cookie: ParsedSetCookie, now = Date.now()): boolean {
  if (cookie.maxAge !== undefined) {
    return cookie.maxAge <= 0;
  }
  if (cookie.expires !== undefined) {
    return cookie.expires.getTime() <= now;
  }
  return false;
}

/**
 * A single-origin cookie jar. Stores cookies by name, drops cookies deleted by
 * the server (Max-Age <= 0 or a past Expires), and sends them on every request.
 */
export class CookieJar {
  private readonly cookies = new Map<string, ParsedSetCookie>();

  store(setCookieHeaders: Iterable<string>, now = Date.now()): void {
    for (const header of setCookieHeaders) {
      const parsed = parseSetCookie(header);
      if (parsed === null) {
        continue;
      }
      if (isCookieExpired(parsed, now)) {
        this.cookies.delete(parsed.name);
      } else {
        this.cookies.set(parsed.name, parsed);
      }
    }
  }

  get(name: string): string | undefined {
    return this.cookies.get(name)?.value;
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }

  get size(): number {
    return this.cookies.size;
  }

  entries(): Array<[string, string]> {
    return [...this.cookies.values()].map((cookie) => [cookie.name, cookie.value]);
  }

  get parsed(): ParsedSetCookie[] {
    return [...this.cookies.values()];
  }

  headerValue(): string | undefined {
    if (this.cookies.size === 0) {
      return undefined;
    }
    return this.entries()
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  clear(): void {
    this.cookies.clear();
  }
}

export interface HttpClientOptions {
  jar?: CookieJar;
  /** Origin sent on state-changing requests. Defaults to the client's base URL. */
  origin?: string | null;
  defaultHeaders?: Record<string, string>;
}

export interface RequestOptions {
  json?: unknown;
  body?:
    | string
    | Uint8Array
    | ReadableStream<Uint8Array>
    | URLSearchParams
    | FormData
    | Blob
    | ArrayBuffer
    | null;
  headers?: Record<string, string>;
  /** Overrides the Origin header; null omits it even for state-changing methods. */
  origin?: string | null;
  redirect?: "follow" | "error" | "manual";
  signal?: AbortSignal;
}

export class HttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly url: string;
  readonly body: Uint8Array;
  readonly bodyText: string;
  readonly setCookies: string[];

  constructor(input: {
    status: number;
    statusText: string;
    headers: Headers;
    url: string;
    body: Uint8Array;
    setCookies: string[];
  }) {
    this.status = input.status;
    this.statusText = input.statusText;
    this.headers = input.headers;
    this.url = input.url;
    this.body = input.body;
    this.bodyText = new TextDecoder("utf-8").decode(input.body);
    this.setCookies = input.setCookies;
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  json<T = unknown>(): T {
    try {
      return JSON.parse(this.bodyText) as T;
    } catch (error) {
      throw new Error(
        `Response from ${this.url} (status ${this.status}) is not valid JSON: ${this.bodyText.slice(0, 500)}`,
        { cause: error },
      );
    }
  }

  text(): string {
    return this.bodyText;
  }
}

/**
 * Cookie-jar HTTP client for the running application. Requests are same-origin
 * by default, so state-changing methods carry an Origin header matching the
 * app's base URL, like a browser fetch would.
 */
export class HttpClient {
  readonly baseUrl: string;
  readonly jar: CookieJar;
  private readonly defaultOrigin: string | null;
  private readonly defaultHeaders: Record<string, string>;

  constructor(baseUrl: string, options: HttpClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.jar = options.jar ?? new CookieJar();
    this.defaultOrigin = options.origin === undefined ? this.baseUrl : options.origin;
    this.defaultHeaders = { ...options.defaultHeaders };
  }

  url(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      return pathOrUrl;
    }
    return new URL(pathOrUrl, `${this.baseUrl}/`).toString();
  }

  async request(method: string, pathOrUrl: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const upperMethod = method.toUpperCase();
    const url = this.url(pathOrUrl);
    const headers = new Headers(this.defaultHeaders);

    for (const [name, value] of Object.entries(options.headers ?? {})) {
      headers.set(name, value);
    }

    let body = options.body ?? undefined;
    if (options.json !== undefined) {
      if (body !== undefined) {
        throw new Error("Pass either `json` or `body`, not both.");
      }
      body = JSON.stringify(options.json);
      if (!headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
    }

    if (!headers.has("cookie")) {
      const cookieHeader = this.jar.headerValue();
      if (cookieHeader !== undefined) {
        headers.set("cookie", cookieHeader);
      }
    }

    const isSafeMethod = upperMethod === "GET" || upperMethod === "HEAD" || upperMethod === "OPTIONS";
    const origin = options.origin === undefined ? (isSafeMethod ? null : this.defaultOrigin) : options.origin;
    if (origin !== null && !headers.has("origin")) {
      headers.set("origin", origin);
    }

    const isStreamBody = body instanceof ReadableStream;
    const response = await fetch(url, {
      method: upperMethod,
      headers,
      body: body as RequestInit["body"],
      // Streaming bodies use chunked transfer encoding (no Content-Length),
      // which requires half-duplex mode in Node's fetch implementation.
      ...(isStreamBody ? { duplex: "half" } : {}),
      redirect: options.redirect ?? "follow",
      signal: options.signal,
    } as RequestInit);

    const setCookies = response.headers.getSetCookie();
    this.jar.store(setCookies);
    const bytes = new Uint8Array(await response.arrayBuffer());

    return new HttpResponse({
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      url: response.url || url,
      body: bytes,
      setCookies,
    });
  }

  get(pathOrUrl: string, options?: Omit<RequestOptions, "json" | "body">): Promise<HttpResponse> {
    return this.request("GET", pathOrUrl, options);
  }

  head(pathOrUrl: string, options?: Omit<RequestOptions, "json" | "body">): Promise<HttpResponse> {
    return this.request("HEAD", pathOrUrl, options);
  }

  post(pathOrUrl: string, options?: RequestOptions): Promise<HttpResponse> {
    return this.request("POST", pathOrUrl, options);
  }

  put(pathOrUrl: string, options?: RequestOptions): Promise<HttpResponse> {
    return this.request("PUT", pathOrUrl, options);
  }

  patch(pathOrUrl: string, options?: RequestOptions): Promise<HttpResponse> {
    return this.request("PATCH", pathOrUrl, options);
  }

  delete(pathOrUrl: string, options?: RequestOptions): Promise<HttpResponse> {
    return this.request("DELETE", pathOrUrl, options);
  }
}

/**
 * Retries a request the server rejects before reading the whole body.
 *
 * The app answers an over-limit upload from its declared length and closes the
 * connection. Node's fetch is then still writing the body and sometimes reports
 * the broken pipe instead of the response that was already sent. Both outcomes
 * mean the upload was refused, so the request is sent again to read the answer.
 */
export async function retryEarlyClose(
  send: () => Promise<HttpResponse>,
  attempts = 5,
): Promise<HttpResponse> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (attempt >= attempts || (code !== "EPIPE" && code !== "ECONNRESET")) {
        throw error;
      }
    }
  }
}
