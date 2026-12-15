import assert from "node:assert/strict";
import { test } from "node:test";
import type { SnapshotParams, SnapshotResult } from "@browser-control/protocol";
import { SnapshotHistory } from "./snapshots.ts";

const params: SnapshotParams = { session_id: "s" };
const first: SnapshotResult = {
  tab_id: 7, url: "https://example.test", title: "Orders", observation_id: "a",
  text: Array.from({ length: 12 }, (_, i) => `- button "Order ${i}" @e${i + 1}`).join("\n"),
  ref_count: 12, truncated: false,
};
const next = { ...first, observation_id: "b" };

test("unchanged replies carry the new observation ID and remain valid as a baseline", () => {
  const history = new SnapshotHistory();
  assert.deepEqual(history.capture(params, first, ""), first);
  const unchanged = history.capture({ ...params, mode: "interactive", max_chars: 40_000, since: "a" }, next, "a");
  assert.deepEqual(unchanged, { ...next, text: "", delta: { kind: "unchanged", base_id: "a" } });
  const again = history.capture({ ...params, since: "b" }, { ...next, observation_id: "c" }, "b");
  assert.deepEqual(again.delta, { kind: "unchanged", base_id: "b" });
});

test("successive patches reconstruct the full outline with one-based line numbers", () => {
  const history = new SnapshotHistory();
  history.capture(params, first, "");
  let previous = first;
  for (const [id, line, count, replacement] of [
    ["b", 1, 0, ['- heading "주문"']],
    ["c", 6, 2, ['- button "수정" @e5', '- text: "Done"']],
    ["d", 1, 1, []],
    ["e", 13, 0, ['- text: "Last"']],
  ] as const) {
    const lines = previous.text.split("\n");
    lines.splice(line - 1, count, ...replacement);
    const current = { ...first, observation_id: id, text: lines.join("\n") };
    const since = previous.observation_id;
    const result = history.capture({ ...params, since }, current, since);
    const { delta, text } = result;
    assert.ok(delta?.kind === "patch");
    assert.deepEqual(delta, { kind: "patch", base_id: since, start_line: line, delete_count: count });
    const reconstructed = previous.text.split("\n");
    reconstructed.splice(delta.start_line - 1, delta.delete_count, ...(text ? text.split("\n") : []));
    assert.equal(reconstructed.join("\n"), current.text);
    previous = current;
  }
});

test("missing or stale baseline IDs and mismatched page or capture scope return full outlines", () => {
  const cases: Array<[Partial<SnapshotParams>, Partial<SnapshotResult>, string]> = [
    [{ since: undefined }, {}, "a"],
    [{ since: "stale" }, {}, "stale"],
    [{}, {}, "different-document"],
    [{}, { tab_id: 8 }, "a"],
    [{}, { url: "https://example.test/other" }, "a"],
    [{}, { title: "Results" }, "a"],
    [{ mode: "full" }, {}, "a"],
    [{ root: "#orders" }, {}, "a"],
    [{ max_chars: 8000 }, {}, "a"],
  ];
  for (const [scope, changes, previousId] of cases) {
    const history = new SnapshotHistory();
    history.capture(params, first, "");
    const current = { ...next, ...changes };
    assert.deepEqual(history.capture({ ...params, since: "a", ...scope }, current, previousId), current);
  }
  const fresh = new SnapshotHistory();
  assert.deepEqual(fresh.capture({ ...params, since: "a" }, next, "a"), next);
});

test("truncated and oversized captures cannot produce or seed compact replies", () => {
  for (const unsafe of [{ ...next, truncated: true }, { ...next, text: next.text + "x".repeat(200_001) }]) {
    const history = new SnapshotHistory();
    const scope = { ...params, max_chars: 300_000 };
    history.capture(scope, first, "");
    assert.deepEqual(history.capture({ ...scope, since: "a" }, unsafe, "a"), unsafe);
    const clean = { ...first, observation_id: "c" };
    assert.deepEqual(history.capture({ ...scope, since: "b" }, clean, "b"), clean);
  }
});

test("when changed text plus patch metadata costs more than the outline, send the outline", () => {
  const history = new SnapshotHistory();
  history.capture(params, { ...first, text: "top\nsmall\nend" }, "");
  const small = { ...next, text: "top\nnew\nend" };
  assert.deepEqual(history.capture({ ...params, since: "a" }, small, "a"), small);
});
