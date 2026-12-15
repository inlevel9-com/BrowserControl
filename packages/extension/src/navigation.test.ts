import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { waitForNavigation } from "./navigation.ts";

const initial = { id: 12, status: "complete", url: "https://example.test/old" } as chrome.tabs.Tab;
const next = { ...initial, url: "https://example.test/new" };

function browser(t: TestContext, ...tabs: chrome.tabs.Tab[]) {
  type Listener = (id: number, info: chrome.tabs.TabChangeInfo) => void;
  const listeners = new Set<Listener>();
  const api = {
    tabs: {
      get: t.mock.fn(async () => {
        const tab = tabs.length > 1 ? tabs.shift() : tabs[0];
        if (!tab) throw new Error("No tab with id: 12");
        return tab;
      }),
      onUpdated: {
        addListener: (listener: Listener) => listeners.add(listener),
        removeListener: (listener: Listener) => listeners.delete(listener),
      },
    },
    scripting: {
      executeScript: t.mock.fn(async (script: { func: () => unknown; injectImmediately: boolean }) => [{ result: script.func() }]),
    },
  };
  Object.assign(globalThis, { chrome: api });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
    assert.equal(listeners.size, 0, "navigation listener leaked");
  });
  return { ...api, listeners };
}

test("open ignores the previous loaded page, including while pendingUrl is set", async (t) => {
  const { tabs, scripting } = browser(t, initial, { ...initial, pendingUrl: next.url }, next);
  const result = await waitForNavigation(initial, {
    timeoutMs: 1000,
    dispatch: async () => initial,
    waitUntil: "domcontentloaded",
  });
  assert.deepEqual(result, { status: "complete", tab: next });
  assert.equal(tabs.get.mock.callCount(), 3);
  assert.equal(scripting.executeScript.mock.callCount(), 0);
});

test("fast same-URL reloads can finish during dispatch", async (t) => {
  const { listeners } = browser(t, initial);
  const result = await waitForNavigation(initial, {
    timeoutMs: 1000,
    dispatch: async () => {
      for (const listener of listeners) listener(initial.id!, { status: "loading" });
    },
  });
  assert.deepEqual(result, { tab: initial, status: "complete" });
});

test("other tabs cannot satisfy a navigation that has not started", async (t) => {
  const { listeners } = browser(t, initial);
  const result = await waitForNavigation(initial, {
    timeoutMs: 20,
    dispatch: async () => {
      for (const listener of listeners) listener(99, { status: "loading" });
    },
  });
  assert.equal(result?.status, "timeout");
});

test("wait nav checks the committed URL and does not confuse interactive with DOMContentLoaded", async (t) => {
  const loading = { ...next, status: "loading" };
  const { scripting } = browser(t, initial, { ...loading, pendingUrl: next.url }, loading);
  Object.assign(globalThis, { document: { readyState: "interactive" }, location: { href: next.url } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "location");
  });
  let probes = 0;
  t.mock.method(performance, "getEntriesByType", () => [{ domContentLoadedEventEnd: probes++ ? 20 : 0 }]);
  const result = await waitForNavigation(initial, { timeoutMs: 1000, waitUntil: "domcontentloaded", urlIncludes: "/new" });
  assert.deepEqual(result, { tab: loading, status: "complete" });
  assert.equal(scripting.executeScript.mock.callCount(), 2);
  assert.equal(scripting.executeScript.mock.calls[0]!.arguments[0].injectImmediately, true);
});

test("load waits for complete without probing the DOM", async (t) => {
  const { scripting } = browser(t, { ...next, status: "loading" }, next);
  assert.deepEqual(await waitForNavigation(initial, { timeoutMs: 1000 }), { tab: next, status: "complete" });
  assert.equal(scripting.executeScript.mock.callCount(), 0);
});

test("none returns the dispatch response without waiting for a tab update", async (t) => {
  const { tabs } = browser(t);
  const pending = { ...initial, pendingUrl: next.url };
  const result = await waitForNavigation(initial, { timeoutMs: 1000, waitUntil: "none", dispatch: async () => pending });
  assert.deepEqual(result, { tab: pending, status: "complete" });
  assert.equal(tabs.get.mock.callCount(), 0);
});

test("closed tabs, dialog errors, and dispatch failures are not timeouts", async (t) => {
  const { tabs } = browser(t);
  assert.equal(await waitForNavigation(initial, { timeoutMs: 1000 }), null);
  tabs.get.mock.mockImplementation(async () => initial);
  const blocked = async () => { throw new Error("dialog pending"); };
  await assert.rejects(waitForNavigation(initial, { timeoutMs: 1000, checkTab: blocked }), /dialog pending/);
  await assert.rejects(waitForNavigation(initial, { timeoutMs: 1000, dispatch: blocked }), /dialog pending/);
});

test("the deadline bounds dispatch and an unresponsive renderer", { timeout: 2000 }, async (t) => {
  const loading = { ...next, status: "loading" };
  const { scripting } = browser(t, loading);
  const stalled = () => new Promise<never>(() => {});
  const dispatch = await waitForNavigation(initial, { timeoutMs: 20, dispatch: stalled });
  assert.equal(dispatch?.status, "timeout");
  scripting.executeScript.mock.mockImplementation(stalled);
  const probe = await waitForNavigation(initial, { timeoutMs: 20, waitUntil: "domcontentloaded" });
  assert.deepEqual(probe, { tab: loading, status: "timeout" });
});
