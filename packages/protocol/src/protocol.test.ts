import { test } from "node:test";
import assert from "node:assert/strict";
import {
  browserFromProcessName,
  browserFromUserAgent,
  compareProtocol,
  isEventFrame,
  isRequestFrame,
  isResponseFrame,
  methodEffect,
  parseRef,
  waitOptionsError,
} from "./index.ts";

test("frame guards", () => {
  assert.ok(isRequestFrame({ id: "1", method: "system.ping" }));
  assert.ok(isResponseFrame({ id: "1", result: {} }));
  assert.ok(isResponseFrame({ id: "1", error: { code: "timeout", message: "x" } }));
  assert.ok(isEventFrame({ event: "system.heartbeat" }));
  assert.ok(!isResponseFrame({ id: "1", method: "x", result: {} }));
});

test("wait options enforce thresholds and mode-specific readiness before dispatch", () => {
  const element = (options: Record<string, unknown>) => waitOptionsError("tool.wait_for_element", { target: "#q", ...options });
  assert.equal(element({ timeout_ms: 1, poll_ms: 16 }), undefined);
  assert.equal(element({ timeout_ms: 300_000, poll_ms: 2000 }), undefined);
  for (const invalid of [0, 300001, 4.5, Infinity, NaN, null, "200"]) {
    assert.equal(element({ timeout_ms: invalid })?.data?.reason, "invalid_timeout");
  }
  for (const invalid of [15, 2001, 16.2, null]) assert.equal(element({ poll_ms: invalid })?.data?.reason, "invalid_poll");
  assert.equal(element({ target: " " })?.data?.reason, "invalid_target");
  assert.equal(element({ state: "unknown" })?.data?.reason, "invalid_state");
  assert.equal(waitOptionsError("tool.navigate", { wait_until: "none" }), undefined);
  assert.equal(waitOptionsError("tool.wait_for_navigation", { wait_until: "none" })?.data?.reason, "invalid_wait_until");
  assert.equal(waitOptionsError("tool.wait_for_navigation", { url_includes: false })?.data?.reason, "invalid_url_filter");
});

test("browser detection", () => {
  assert.equal(browserFromUserAgent("Mozilla/5.0 Chrome/156.0.0.0 Whale/5.39.412.57 Safari/537.36").name, "whale");
  assert.equal(browserFromUserAgent("Mozilla/5.0 Chrome/156.0 Edg/156.0").name, "edge");
  assert.equal(browserFromUserAgent("Mozilla/5.0 Chrome/156.0 Safari/537.36", ["Brave", "Chromium"]).name, "brave");
  assert.equal(browserFromUserAgent("Mozilla/5.0 Chrome/156.0 Safari/537.36").name, "chrome");
  assert.equal(browserFromProcessName("Arc"), "arc");
  assert.equal(browserFromProcessName("Dia Helper"), "dia");
  assert.equal(browserFromProcessName("Google Chrome"), "chrome");
  assert.equal(browserFromProcessName("Brave Browser"), "brave");
});

test("refs, effects, versions", () => {
  assert.equal(parseRef("@e12"), "e12");
  assert.equal(parseRef("e3"), "e3");
  assert.equal(parseRef("button.primary"), null);
  assert.equal(methodEffect("tool.click"), "mutate");
  assert.equal(methodEffect("tool.snapshot"), "read");
  assert.equal(methodEffect("session.start"), "control");
  assert.equal(compareProtocol("1.0", "1.1"), -1);
});
