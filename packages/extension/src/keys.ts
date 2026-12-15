// Key combo → CDP Input.dispatchKeyEvent parameters.
export interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  capslock: { key: "CapsLock", code: "CapsLock", keyCode: 20 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const MODS: Record<string, number> = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 };

// CDP inserts the supplied text verbatim. Both characters on a US key share
// the physical code and Windows virtual key code, even for literal symbols.
const PRINTABLE = new Map<string, { shifted: string; code: string; keyCode: number }>();
function addKey(plain: string, shifted: string, code: string, keyCode: number): void {
  const physical = { shifted, code, keyCode };
  PRINTABLE.set(plain, physical);
  PRINTABLE.set(shifted, physical);
}
for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") addKey(letter.toLowerCase(), letter, `Key${letter}`, letter.charCodeAt(0));
for (const [digit, shifted] of [...")!@#$%^&*("].entries()) addKey(String(digit), shifted, `Digit${digit}`, 48 + digit);
addKey(";", ":", "Semicolon", 186);
addKey("=", "+", "Equal", 187);
addKey(",", "<", "Comma", 188);
addKey("-", "_", "Minus", 189);
addKey(".", ">", "Period", 190);
addKey("/", "?", "Slash", 191);
addKey("`", "~", "Backquote", 192);
addKey("[", "{", "BracketLeft", 219);
addKey("\\", "|", "Backslash", 220);
addKey("]", "}", "BracketRight", 221);
addKey("'", '"', "Quote", 222);

export interface ParsedCombo {
  modifiers: number;
  spec: KeySpec;
}

/** Parse `Control+Shift+a`, `Enter`, `cmd+k`, `a`. */
export function parseKeyCombo(combo: string): ParsedCombo {
  const parts = combo.split("+").map((p) => p.trim());
  let last = parts.pop()!;
  // A literal '+' (alone or in 'Control++') occupies the last two empty parts.
  if (!last && parts.at(-1) === "") {
    parts.pop();
    last = "+";
  }
  if (!last) throw new Error("empty key combo");
  let modifiers = 0;
  for (const p of parts) {
    const m = MODS[p.toLowerCase()];
    if (typeof m !== "number") throw new Error(`unknown modifier "${p}"`);
    modifiers |= m;
  }
  const name = last.toLowerCase();
  if (Object.hasOwn(NAMED, name)) return { modifiers, spec: NAMED[name]! };
  if (last.length === 1) {
    const physical = PRINTABLE.get(last);
    const key = physical && (modifiers & 8) ? physical.shifted : last;
    const text = modifiers & (2 | 4) ? undefined : key; // ctrl/meta combos produce no text
    return { modifiers, spec: { key, code: physical?.code ?? "", keyCode: physical?.keyCode ?? last.charCodeAt(0), text } };
  }
  throw new Error(`unknown key "${last}"`);
}
