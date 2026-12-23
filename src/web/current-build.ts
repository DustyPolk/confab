/** Which build of the web app runs. `public/sw.js` keeps one for when the server can't be reached. */

/** Lets the service worker keep the current build. Without one, Confab opens only with a connection. */
export function keepBuildForLater(): void {
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }
}

/** Whether the service worker started its kept build, because the server could not be reached. */
export function startedKeptBuild(): boolean {
  return document.querySelector('meta[name="confab-kept-build"]') !== null;
}

/** Whether the server has another build than the one that runs. */
async function hasNewerBuild(): Promise<boolean> {
  const own = document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src");
  if (own == null) {
    return false;
  }
  try {
    const response = await fetch("/", { cache: "no-store" });
    return response.ok && !(await response.text()).includes(own);
  } catch {
    return false;
  }
}

/**
 * After opening without the server: starts the newest build, unless that would lose
 * something typed. True when the page is about to be replaced.
 */
export async function replaceOldBuild(hasUnsavedDraft: boolean): Promise<boolean> {
  if (!(await hasNewerBuild())) {
    return false;
  }
  // A Draft that was saved is there again after the reload.
  const selector = hasUnsavedDraft ? "textarea" : "textarea:not([data-keeps-draft])";
  const hasText = [...document.querySelectorAll<HTMLTextAreaElement>(selector)].some(
    ({ value }) => value !== "",
  );
  if (hasText) {
    return false;
  }
  window.location.reload();
  return true;
}
