import type { NavigateParams, NavigateResult } from "@browser-control/protocol";

interface NavigationOptions {
  timeoutMs: number;
  waitUntil?: NavigateParams["wait_until"];
  urlIncludes?: string;
  /** Omit to inspect the current navigation (wait nav). */
  dispatch?: () => Promise<chrome.tabs.Tab | void>;
  checkTab?: (tab: chrome.tabs.Tab) => Promise<void>;
}

type NavigationState = { tab: chrome.tabs.Tab; status: NavigateResult["status"] };

// "interactive" starts before deferred scripts run. Check the actual event instead.
// Chrome normally delays injection until document_idle, which would defeat this wait.
async function domContentLoaded(tab: chrome.tabs.Tab): Promise<boolean> {
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id! },
    injectImmediately: true,
    world: "ISOLATED",
    func: () => {
      const timing = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      return { url: location.href, ready: document.readyState === "complete" || (timing?.domContentLoadedEventEnd ?? 0) > 0 };
    },
  }).catch(() => []); // A frame can be replaced mid-probe. Restricted pages can still reach load.
  const probe = results[0]?.result;
  return probe?.ready === true && probe.url === tab.url;
}

/** One budget for dispatch, tab reads, and renderer probes. null means the tab closed. */
export async function waitForNavigation(
  initial: chrome.tabs.Tab,
  { timeoutMs, waitUntil = "load", urlIncludes, dispatch, checkTab }: NavigationOptions,
): Promise<NavigationState | null> {
  const tabId = initial.id!;
  const deadline = performance.now() + timeoutMs;
  let latest = initial;
  let started = !dispatch;
  function observe(tab: chrome.tabs.Tab): void {
    latest = tab;
    if (tab.url !== initial.url || (tab.status === "loading" && initial.status !== "loading")) started = true;
  }

  // Register before dispatch so a fast reload that ends at the same URL isn't missed.
  function onUpdated(id: number, change: chrome.tabs.TabChangeInfo): void {
    if (id === tabId && (change.status === "loading" || change.url !== undefined)) started = true;
  }

  const timeout = (): NavigationState => ({ tab: latest, status: "timeout" });
  async function poll(): Promise<NavigationState | null> {
    if (dispatch) {
      const updated = await dispatch();
      if (updated) observe(updated);
      if (waitUntil === "none") return { tab: latest, status: "complete" };
    }
    while (performance.now() < deadline) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return null;
      await checkTab?.(tab);
      if (performance.now() >= deadline) break;
      observe(tab);
      // pendingUrl belongs to an uncommitted navigation. Even a "complete" document
      // (and its DOMContentLoaded timing) still describes the previous page.
      if (started && !tab.pendingUrl && (!urlIncludes || tab.url?.includes(urlIncludes))) {
        if (tab.status === "complete" || (waitUntil === "domcontentloaded" && await domContentLoaded(tab))) {
          return { tab, status: "complete" };
        }
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
    }
    return timeout();
  }

  if (dispatch) chrome.tabs.onUpdated.addListener(onUpdated);
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<NavigationState>((resolve) => {
    timer = setTimeout(() => resolve(timeout()), timeoutMs);
  });
  try {
    const result = await Promise.race([poll(), expired]);
    // A blocked event loop can deliver a late response before the timer fires.
    return performance.now() >= deadline ? timeout() : result;
  } finally {
    clearTimeout(timer!);
    if (dispatch) chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}
