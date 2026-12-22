import { expect, type Locator, type Page, type WebSocketRoute } from "@playwright/test";

import { startApp, type RunningApp, type StartAppOptions } from "../harness";

export interface BrowserMonitor {
  externalRequests: string[];
  failedRequests: string[];
  consoleErrors: string[];
}

/**
 * Records every failed request except the SPA's own cancellations.
 *
 * The SPA cancels its in-flight requests with AbortController when a view
 * changes, and Chromium reports that as ERR_ABORTED (WebKit: "Load request
 * cancelled"). Whether a request is still
 * in flight at that moment depends on machine speed, so it is not a failure.
 * Network and server failures use other codes.
 */
export function recordFailedRequests(page: Page, failedRequests: string[]): void {
  page.on("requestfailed", (request) => {
    const errorText = request.failure()?.errorText ?? "failed";
    if (errorText === "net::ERR_ABORTED" || errorText === "Load request cancelled") {
      return;
    }
    failedRequests.push(`${request.method()} ${request.url()}: ${errorText}`);
  });
}

/**
 * Monitors a browser page for third-party requests, failed requests, and
 * console errors. Expected HTTP error responses (for example an unauthenticated
 * session probe or an intentional 409) must be listed so only unexpected errors
 * fail a test.
 */
export function monitorPage(
  page: Page,
  app: RunningApp,
  expectedHttpErrorStatuses: readonly number[] = [],
): BrowserMonitor {
  const monitor: BrowserMonitor = { externalRequests: [], failedRequests: [], consoleErrors: [] };
  page.on("request", (request) => {
    const url = request.url();
    if ((url.startsWith("http://") || url.startsWith("https://")) && !url.startsWith(`${app.baseUrl}/`)) {
      monitor.externalRequests.push(url);
    }
  });
  recordFailedRequests(page, monitor.failedRequests);
  page.on("console", (message) => {
    if (message.type() !== "error") {
      return;
    }
    const text = message.text();
    const resourceStatus = /^Failed to load resource: the server responded with a status of (\d+) /.exec(
      text,
    );
    if (resourceStatus !== null && expectedHttpErrorStatuses.includes(Number(resourceStatus[1]))) {
      return;
    }
    monitor.consoleErrors.push(text);
  });
  page.on("pageerror", (error) => {
    monitor.consoleErrors.push(error.message);
  });
  return monitor;
}

export async function withApp(
  fn: (app: RunningApp) => Promise<void>,
  options?: StartAppOptions,
): Promise<void> {
  const app = await startApp(options);
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

export function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** Waits until the shell's realtime WebSocket reports an open connection. */
export async function waitForRealtimeConnected(page: Page): Promise<void> {
  await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open");
}

/**
 * Lets a test drop the page's realtime connection, after which the page connects
 * again. Call it before the page loads.
 */
export async function controlRealtime(page: Page): Promise<{ reconnect(): Promise<void> }> {
  const connections: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (connection) => {
    connection.connectToServer();
    connections.push(connection);
  });
  return {
    async reconnect() {
      const before = connections.length;
      await connections.at(-1)!.close();
      await expect.poll(() => connections.length, { timeout: 15_000 }).toBeGreaterThan(before);
      await waitForRealtimeConnected(page);
    },
  };
}

/**
 * Keeps the page's next realtime connections from reaching the server until
 * `release`. `requested` resolves when the page asks for the first one.
 */
export async function holdRealtime(
  page: Page,
): Promise<{ requested: Promise<void>; release(): void }> {
  let onRequested = (): void => undefined;
  let release = (): void => undefined;
  const requested = new Promise<void>((resolve) => (onRequested = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.routeWebSocket(/\/ws(\?|$)/, async (connection) => {
    onRequested();
    await released;
    connection.connectToServer();
  });
  return { requested, release: () => release() };
}

/** Signs a browser page in through the real /signin form and waits for the shell. */
export async function signInThroughUi(
  page: Page,
  app: RunningApp,
  email: string,
  password: string,
): Promise<void> {
  await page.goto(`${app.baseUrl}/signin`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app.baseUrl}/`);
  // The address changes before the answer that opens Confab arrives.
  await expect(page.locator(".shell")).toBeVisible();
}

/** On a phone (`<= 760px`), goes to the Home screen, where the Channels and DMs are. */
export async function openPhoneHome(page: Page): Promise<void> {
  const tabs = page.getByRole("navigation", { name: "Main" });
  const back = page.getByTestId("phone-back");
  // Which of the two shows can only be told once Confab has opened.
  await expect(page.locator(".shell")).toBeVisible();
  if (await tabs.isVisible()) {
    await tabs.getByRole("link", { name: "Home" }).click();
  } else if (await back.isVisible()) {
    await back.click();
  }
}

/** Verifies the signed-in User's identity in the bottom-left Account trigger (and optional role). */
export async function expectSignedInIdentity(
  page: Page,
  displayName: string,
  handle?: string,
  role?: "Admin" | "Member",
): Promise<void> {
  const trigger = page.getByTestId("account-menu-trigger");
  const expectedLabel =
    handle !== undefined
      ? `Account menu for ${displayName} (@${handle})`
      : new RegExp(`Account menu for ${displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(@`);
  await expect(trigger).toHaveAttribute("aria-label", expectedLabel);
  if (role !== undefined) {
    await expect(trigger).toHaveAttribute("title", new RegExp(`· ${role}$`));
  }
}

/** Opens the Account menu popover from the sidebar footer. */
export async function openAccountMenu(page: Page): Promise<Locator> {
  await openPhoneHome(page);
  const menu = page.getByTestId("account-menu");
  if (!(await menu.isVisible())) {
    const youTab = page.getByTestId("you-tab");
    await ((await youTab.isVisible()) ? youTab : page.getByTestId("account-menu-trigger")).click();
    await expect(menu).toBeVisible();
  }
  return menu;
}

/** Opens the Profile dialog through the Account menu popover. */
export async function openProfileDialog(page: Page): Promise<Locator> {
  const menu = await openAccountMenu(page);
  await menu.getByRole("menuitem", { name: /Profile/ }).click();
  const dialog = page.getByRole("dialog", { name: "Your profile" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Signs out via the Account menu popover. */
export async function signOutThroughUi(page: Page): Promise<void> {
  const menu = await openAccountMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
}

/** Opens the docked right-hand Channel Members pane via the Channel header toggle. */
export async function openChannelMembers(page: Page): Promise<Locator> {
  const panel = page.getByTestId("channel-members-panel");
  if (!(await panel.isVisible())) {
    await page.getByTestId("channel-members-toggle").click();
    await expect(panel).toBeVisible();
  }
  return panel;
}

/** Hovers a Message row so its floating Slack action bar is active, then clicks a control inside it. */
export async function clickMessageAction(item: Locator, action: Locator): Promise<void> {
  await item.hover();
  await action.click();
}
