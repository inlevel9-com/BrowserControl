import { test } from "node:test";
import assert from "node:assert/strict";
import { parseKeyCombo } from "./keys.ts";

test("parses combos", () => {
  assert.deepEqual(parseKeyCombo("Enter").spec.key, "Enter");
  const c = parseKeyCombo("Control+Shift+a");
  assert.equal(c.modifiers, 2 | 8);
  assert.equal(c.spec.key, "A");
  assert.equal(c.spec.text, undefined);
  assert.equal(parseKeyCombo("cmd+k").modifiers, 4);
  assert.equal(parseKeyCombo("x").spec.text, "x");
  assert.throws(() => parseKeyCombo("Hyper+x"));
});

test("Shift changes both key and inserted text while keeping the US physical key", () => {
  for (const [base, shifted, code, keyCode] of [
    ["a", "A", "KeyA", 65],
    ["1", "!", "Digit1", 49],
    ["0", ")", "Digit0", 48],
    [";", ":", "Semicolon", 186],
    ["=", "+", "Equal", 187],
    ["\\", "|", "Backslash", 220],
    ["'", '"', "Quote", 222],
  ] as const) {
    assert.deepEqual(parseKeyCombo(base).spec, { key: base, text: base, code, keyCode });
    const spec = { key: shifted, text: shifted, code, keyCode };
    assert.deepEqual(parseKeyCombo(`Shift+${base}`), { modifiers: 8, spec });
    assert.deepEqual(parseKeyCombo(shifted), { modifiers: 0, spec });
  }
  assert.deepEqual(parseKeyCombo("Shift++"), parseKeyCombo("Shift+="));
  assert.equal(parseKeyCombo("Shift+Tab").spec.key, "Tab");
  assert.equal(parseKeyCombo("한").spec.text, "한");
});

test("shortcuts preserve modifiers and physical keys without inserting text", () => {
  const ctrl = parseKeyCombo("Control++");
  assert.equal(ctrl.modifiers, 2);
  assert.equal(ctrl.spec.key, "+");
  assert.equal(ctrl.spec.code, "Equal");
  assert.equal(ctrl.spec.text, undefined);
  const cmd = parseKeyCombo("cmd+Shift+1");
  assert.equal(cmd.modifiers, 4 | 8);
  assert.equal(cmd.spec.key, "!");
  assert.equal(cmd.spec.code, "Digit1");
  assert.equal(cmd.spec.text, undefined);
  assert.throws(() => parseKeyCombo("Hyper++"), /unknown modifier/);
});
