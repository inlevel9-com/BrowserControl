import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { SessionManager, type Session } from "./sessions.ts";

function setup(t: TestContext) {
  const sessions = new SessionManager();
  const s: Session = { id: "agent", windowId: 1, activeTabId: 11, borrowed: new Map(), interruptCount: 0, createdAt: 0, incognito: false };
  sessions.sessions.set(s.id, s);
  // Tab 11 is in the Agent Window, tab 21 is the only tab in the user's window.
  // Like Chrome, the mock drops a window when its last tab moves away.
  const locations = new Map([[11, 1], [21, 2]]);
  const get = async (id: number) => {
    const windowId = locations.get(id);
    if (windowId === undefined) throw new Error("tab missing");
    return { id, windowId, active: true, index: 0, incognito: false };
  };
  const tabs = {
    get,
    async move(id: number, { windowId }: { windowId: number }) {
      if (!locations.has(id)) throw new Error("tab missing");
      locations.set(id, windowId);
      return get(id);
    },
    async update(id: number) { return get(id); },
    async query({ windowId }: { windowId: number }) {
      return [...locations].filter(([, w]) => w === windowId).map(([id]) => ({ id, windowId }));
    },
  };
  const windows = {
    async get(id: number) {
      if (![...locations.values()].includes(id)) throw new Error("window missing");
      return { id };
    },
    async getAll() {
      return [...new Set(locations.values())].map((id) => ({ id, incognito: id === 4 }));
    },
    async create({ tabId }: { tabId: number }) {
      await tabs.move(tabId, { windowId: 5 });
      return { id: 5 };
    },
    async remove(windowId: number) {
      for (const [id, w] of locations) if (w === windowId) locations.delete(id);
    },
  };
  Object.assign(globalThis, { chrome: { tabs, windows } });
  t.after(() => { Reflect.deleteProperty(globalThis, "chrome"); });
  return { sessions, s, tabs, windows, locations };
}

test("stopping returns a lone user tab to a new window, skipping all Agent Windows and incognito windows", async (t) => {
  const { sessions, s, locations } = setup(t);
  sessions.sessions.set("other", { ...s, id: "other", windowId: 3, activeTabId: 31, borrowed: new Map() });
  locations.set(31, 3);
  locations.set(41, 4);
  await sessions.borrowTab(s, 21);
  assert.deepEqual(await sessions.destroy(s.id), { returned: [21], closed: [11] });
  assert.equal(locations.get(21), 5);
  assert.equal(sessions.get(s.id), undefined);
});

test("a borrowed tab moved into a second Agent Window cannot be controlled or closed by that session", async (t) => {
  const { sessions, s, locations } = setup(t);
  const other = { ...s, id: "other", windowId: 3, activeTabId: 21, borrowed: new Map() };
  sessions.sessions.set(other.id, other);
  await sessions.borrowTab(s, 21);
  locations.set(21, 3);
  assert.equal(await sessions.owner(21), undefined);
  await assert.rejects(sessions.resolveTab(s, 21), { reason: "tab_not_controlled" });
  await assert.rejects(sessions.resolveTab(other, 21), { reason: "tab_not_controlled" });
  await assert.rejects(sessions.resolveTab(other), { reason: "tab_not_controlled" });
  assert.deepEqual(await sessions.destroy(other.id), { returned: [], closed: [] });
  assert.equal(locations.get(21), 3);
  assert.deepEqual(await sessions.destroy(s.id), { returned: [21], closed: [11] });
});

test("a failed manual return remains protected and can be retried", async (t) => {
  const { sessions, s, tabs, locations } = setup(t);
  locations.set(22, 2);
  await sessions.borrowTab(s, 21);
  const move = tabs.move;
  tabs.move = async () => { throw new Error("move failed"); };
  await assert.rejects(sessions.returnTab(s, 21), /move failed/);
  assert.ok(s.borrowed.has(21));
  assert.equal(s.activeTabId, 21);
  tabs.move = move;
  assert.equal(await sessions.returnTab(s, 21), 2);
  assert.equal(s.borrowed.size, 0);
  assert.equal(s.activeTabId, null);
  assert.equal(locations.get(21), 2);
});

test("a failed return at stop keeps the window open and still returns other borrowed tabs", async (t) => {
  const { sessions, s, tabs, locations } = setup(t);
  locations.set(22, 2);
  locations.set(23, 2);
  await sessions.borrowTab(s, 21);
  await sessions.borrowTab(s, 22);
  const move = tabs.move;
  tabs.move = async (id, opts) => {
    if (id === 21) throw new Error("move failed");
    return move(id, opts);
  };
  assert.deepEqual(await sessions.destroy(s.id), { returned: [22], closed: [] });
  assert.equal(locations.get(21), 1);
  assert.equal(locations.get(22), 2);
  assert.equal(await sessions.owner(21), undefined);
});

test("failed activation and tab replacement retain the borrowed tab's return information", async (t) => {
  const { sessions, s, tabs, locations } = setup(t);
  tabs.update = async () => { throw new Error("cannot activate"); };
  await sessions.borrowTab(s, 21);
  locations.delete(21);
  locations.set(25, 1);
  sessions.replaceTab(25, 21);
  assert.equal(s.activeTabId, 25);
  assert.equal(s.borrowed.get(25)?.fromWindowId, 2);
  assert.deepEqual(await sessions.destroy(s.id), { returned: [25], closed: [11] });
  assert.equal(locations.get(25), 5);
});

test("a failed window close never reports tabs as closed", async (t) => {
  const { sessions, s, windows, locations } = setup(t);
  windows.remove = async () => { throw new Error("window busy"); };
  assert.deepEqual(await sessions.destroy(s.id), { returned: [], closed: [] });
  assert.equal(locations.get(11), 1);
});

test("stopping during a borrow waits for the incoming move before returning the tab", async (t) => {
  const { sessions, s, tabs, locations } = setup(t);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const move = tabs.move;
  tabs.move = async (id, opts) => {
    if (opts.windowId === 1) await pending;
    return move(id, opts);
  };
  const borrowing = sessions.borrowTab(s, 21);
  await Promise.resolve();
  assert.ok(s.borrowed.has(21));
  const stopping = sessions.destroy(s.id);
  release();
  await assert.rejects(borrowing, /session ended/);
  assert.deepEqual(await stopping, { returned: [21], closed: [11] });
  assert.equal(locations.get(21), 5);
});

test("creating a window without moving the borrowed tab never counts as a return", async (t) => {
  const { sessions, s, windows, locations } = setup(t);
  await sessions.borrowTab(s, 21);
  windows.create = async () => ({ id: 5 });
  assert.deepEqual(await sessions.destroy(s.id), { returned: [], closed: [] });
  assert.equal(locations.get(21), 1);
});
