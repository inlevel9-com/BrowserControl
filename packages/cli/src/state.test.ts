import { test } from "node:test";
import assert from "node:assert/strict";
import { RpcFailure } from "@browser-control/protocol";
import { DaemonState, displayBrowserName, type BrowserClient, type DaemonSession } from "./daemon/state.ts";

function client(id: string, name: string, label = "", procBrowser?: string): BrowserClient {
  return {
    instanceId: id,
    label,
    browser: { name, version: "156" },
    extensionVersion: "0.1.0",
    protocolVersion: "1.0",
    process: procBrowser ? { pid: 1, name: procBrowser, browser: procBrowser } : undefined,
    connectedAt: 0,
    lastSeen: 0,
    ws: {} as never,
  };
}

test("selectBrowser", () => {
  const s = new DaemonState();
  assert.equal((s.selectBrowser() as { code: string }).code, "no_browser_connected");
  s.browsers.set("a", client("a", "chrome", "work"));
  assert.equal((s.selectBrowser() as { client: BrowserClient }).client.instanceId, "a");
  s.browsers.set("b", client("b", "chrome", "", "arc"));
  assert.equal((s.selectBrowser() as { code: string }).code, "multiple_browsers_online");
  assert.equal((s.selectBrowser("work") as { client: BrowserClient }).client.instanceId, "a");
  assert.equal((s.selectBrowser("arc") as { client: BrowserClient }).client.instanceId, "b");
  assert.equal((s.selectBrowser("B") as { client: BrowserClient }).client.instanceId, "b");
  assert.equal((s.selectBrowser("edge") as { code: string }).code, "not_found");
  assert.equal(displayBrowserName(client("x", "chrome", "", "dia")), "Dia");
});

test("session ids are 4 lowercase letters and unique", () => {
  const s = new DaemonState();
  const ids = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = s.newSessionId();
    assert.match(id, /^[a-z]{4}$/);
    s.tombstones.set(id, { reason: "x", at: 0 });
    ids.add(id);
  }
  assert.equal(ids.size, 200);
});

function sessionQueue() {
  const state = new DaemonState();
  const owner = client("a", "chrome");
  state.browsers.set(owner.instanceId, owner);
  const session: DaemonSession = {
    id: "abcd", browserInstanceId: owner.instanceId, createdAt: 0, lastActivityAt: 0,
    interrupted: false, interruptCount: 0, queue: Promise.resolve(),
  };
  state.sessions.set(session.id, session);
  const calls: string[] = [];
  const enqueue = (method: string) => state.enqueueTool(session, method, async () => {
    calls.push(method);
    return method;
  });
  return { state, owner, session, enqueue, calls };
}

const stopped = (e: unknown) => e instanceof RpcFailure && e.error.code === "user_aborted" && e.error.data?.reason === "user_interrupt";

test("Stop during a wait discards queued mutations and allows reads during the interruption", async () => {
  const { state, owner, session, enqueue, calls } = sessionQueue();
  const wait = state.enqueueTool(session, "tool.wait_for_element", async () => state.interruptSession(session.id, owner));
  const click = enqueue("tool.click");
  const snapshot = enqueue("tool.snapshot");
  assert.equal(await wait, true);
  assert.throws(() => enqueue("tool.fill"), stopped);
  await assert.rejects(click, stopped);
  assert.equal(await snapshot, "tool.snapshot");
  await enqueue("tool.get_text");
  assert.deepEqual(calls, ["tool.snapshot", "tool.get_text"]);
});

test("resume admits new actions without reviving actions queued before Stop", async () => {
  const { state, owner, session, enqueue, calls } = sessionQueue();
  const old = enqueue("tool.click");
  state.interruptSession(session.id, owner);
  session.interrupted = false;
  const fresh = enqueue("tool.fill");
  await assert.rejects(old, stopped);
  assert.equal(await fresh, "tool.fill");
  assert.deepEqual(calls, ["tool.fill"]);
});

test("ending a session discards queued reads and mutations with the session's end reason", async () => {
  const { state, session, enqueue, calls } = sessionQueue();
  const read = enqueue("tool.snapshot");
  const click = enqueue("tool.click");
  state.sessions.delete(session.id);
  state.tombstones.set(session.id, { reason: "user_closed_window", at: Date.now() });
  const ended = (e: unknown) => e instanceof RpcFailure && e.error.code === "not_found" && e.error.data?.reason === "session_user_closed_window";
  await assert.rejects(read, ended);
  await assert.rejects(click, ended);
  assert.deepEqual(calls, []);
});

test("foreign or stale browser events cannot interrupt the owner's queue", async () => {
  const { state, session, enqueue, calls } = sessionQueue();
  const other = client("b", "edge");
  state.browsers.set(other.instanceId, other);
  const first = enqueue("tool.click");
  assert.equal(state.interruptSession(session.id, other), false);
  assert.equal(state.interruptSession(session.id, client("a", "chrome")), false);
  const second = enqueue("tool.fill");
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["tool.click", "tool.fill"]);
});
