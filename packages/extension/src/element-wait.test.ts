import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForElement } from "./element-wait.ts";

const params = { session_id: "s", target: "#orders", timeout_ms: 1000, poll_ms: 16 };
const visible = { attached: true, visible: true };
const hidden = { attached: true, visible: false };
const absent = { attached: false, visible: false };

test("each wait state uses the requested condition and returns the matching probe", async () => {
  for (const [state, samples] of [
    [undefined, [hidden, visible]],
    ["visible", [absent, visible]],
    ["attached", [absent, hidden]],
    ["hidden", [visible, hidden]],
    ["hidden", [absent]],
    ["detached", [hidden, absent]],
  ] as const) {
    let index = 0;
    const result = await waitForElement(7, { ...params, state }, async () => {
      const sample = samples[index++];
      assert.ok(sample, "should stop polling at the first match");
      return sample;
    });
    assert.equal(index, samples.length);
    const { elapsed_ms, ...evidence } = result;
    assert.ok(elapsed_ms >= 0);
    assert.deepEqual(evidence, { tab_id: 7, matched: true, ...samples.at(-1) });
  }
});

test("inspection errors are propagated even when waiting for absence", async () => {
  const error = new Error("ref_not_found");
  for (const state of ["visible", "hidden", "detached"] as const) {
    const result = waitForElement(7, { ...params, state }, async () => { throw error; });
    await assert.rejects(result, (e) => e === error);
  }
});

test("an unresponsive renderer times out with no evidence of absence", { timeout: 2000 }, async () => {
  const result = await waitForElement(7, { ...params, state: "hidden", timeout_ms: 30 }, () => new Promise<never>(() => {}));
  assert.equal(result.matched, false);
  assert.equal(result.attached, null);
  assert.equal(result.visible, null);
});

test("a late match cannot replace the last probe completed within the deadline", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const result = await waitForElement(7, params, async () => {
    if (!now) {
      now = 1;
      return hidden;
    }
    now = params.timeout_ms + 1;
    return visible;
  });
  assert.deepEqual(result, { tab_id: 7, matched: false, elapsed_ms: params.timeout_ms + 1, ...hidden });
});
