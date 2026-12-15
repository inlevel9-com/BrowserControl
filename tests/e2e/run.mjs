// End-to-end: real Chromium + unpacked extension + daemon + bctl CLI against a local fixture site.
// Usage: node tests/e2e/run.mjs [--headful] [--browser "/Applications/Whale.app/Contents/MacOS/Whale"]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const extDist = join(tmpdir(), `bctl-e2e-ext-${process.pid}`);
const bctlBin = resolve(root, "packages/cli/bin/bctl.js");
const args = process.argv.slice(2);
const headful = args.includes("--headful");
const browserArg = args.includes("--browser") ? args[args.indexOf("--browser") + 1] : null;
// Pick a free loopback port for the daemon so parallel/leaked runs never collide.
const PORT = await new Promise((r) => { const srv = createServer(); srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => r(p)); }); });
const tmp = join(tmpdir(), `bctl-e2e-${process.pid}`);
const home = join(tmp, "home");
const profile = join(tmp, "profile");
const downloadsDir = join(tmp, "downloads");
mkdirSync(home, { recursive: true });
mkdirSync(join(profile, "Default"), { recursive: true });
mkdirSync(downloadsDir, { recursive: true });
// Keep test downloads out of the real ~/Downloads and never prompt.
writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false, directory_upgrade: true }, savefile: { default_directory: downloadsDir } }));

// Build a private copy of the extension whose default daemon port is the e2e port.
await promisify(execFile)(process.execPath, [resolve(root, "packages/extension/build.mjs")], { env: { ...process.env, BCTL_EXT_OUT: extDist, BCTL_DAEMON_WS_URL: `ws://127.0.0.1:${PORT}` } });
assert.ok(existsSync(join(extDist, "manifest.json")), "extension build failed");
assert.ok(existsSync(resolve(root, "packages/cli/dist/bctl.mjs")), "build the CLI first: pnpm build");

function playwrightCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "darwin") return join(homedir(), "Library/Caches/ms-playwright");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData/Local"), "ms-playwright");
  return join(homedir(), ".cache/ms-playwright");
}

function findBrowser() {
  if (browserArg) return browserArg;
  // Branded Google Chrome 137+ ignores --load-extension; prefer Chromium / Chrome for Testing builds.
  const pw = playwrightCache();
  const inBuild = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-win64/chrome.exe",
    "chrome-win/chrome.exe",
  ];
  const pwChromium = existsSync(pw)
    ? readdirSync(pw)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
        .flatMap((d) => inBuild.map((p) => join(pw, d, p)))
        .find((p) => existsSync(p))
    : undefined;
  const candidates =
    process.platform === "darwin"
      ? [pwChromium, "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : process.platform === "win32"
        ? [pwChromium]
        : [pwChromium, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/opt/google/chrome/chrome"];
  const found = candidates.filter(Boolean).find((p) => existsSync(p));
  assert.ok(found, "no Chromium browser found; run `npx playwright install chromium` or pass --browser <path>");
  return found;
}

// ---- fixture site
const fixtures = join(here, "fixtures");
// Hold an image open until the test releases it. DOMContentLoaded can fire
// while load is pending, independent of browser/CI speed.
const pendingImages = new Set();
const site = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/loading") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><title>Loading fixture</title><h1>Ready</h1><img src="/pending-image">');
    return;
  }
  if (url.pathname === "/pending-image") {
    pendingImages.add(res);
    res.once("close", () => pendingImages.delete(res));
    return;
  }
  if (url.pathname === "/download/report.csv") {
    res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="report.csv"' });
    res.end("name,score\nAnn,90\n");
    return;
  }
  if (url.pathname === "/api/ping") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  const file = join(fixtures, url.pathname === "/" ? "index.html" : url.pathname);
  if (!existsSync(file)) {
    res.writeHead(404);
    res.end("nope");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(readFileSync(file));
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${site.address().port}`;

// ---- daemon (foreground, own home, own port)
const env = { ...process.env, BCTL_HOME: home, BCTL_AUTO_START: "0", BCTL_PORT: String(PORT) };
const daemon = spawn(process.execPath, [bctlBin, "daemon", "start", "--foreground", "--port", String(PORT)], { env, stdio: ["ignore", "pipe", "pipe"] });
let daemonLog = "";
daemon.stdout.on("data", (d) => (daemonLog += d));
daemon.stderr.on("data", (d) => (daemonLog += d));

const execFileP = promisify(execFile);
async function bctl(...a) {
  try {
    const { stdout } = await execFileP(process.execPath, [bctlBin, "--json", ...a], { env, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (e) {
    throw new Error(`bctl ${a.join(" ")} failed: ${(e.stdout || "").trim()} ${(e.stderr || "").trim()}`);
  }
}
async function bctlTimeout(...a) {
  try {
    await execFileP(process.execPath, [bctlBin, "--json", ...a], { env });
  } catch (e) {
    assert.equal(e.code, 1, e.stderr);
    const value = JSON.parse(e.stdout);
    assert.ok(!value.error, e.stdout);
    return value;
  }
  throw new Error(`expected timeout for bctl ${a.join(" ")}`);
}
async function bctlFail(...a) {
  return bctlFailEnv(env, ...a);
}
async function bctlFailEnv(e2, ...a) {
  try {
    await execFileP(process.execPath, [bctlBin, "--json", ...a], { env: e2 });
  } catch (e) {
    try {
      return JSON.parse(e.stdout).error;
    } catch {
      return { code: "?", message: `${e.stdout} ${e.stderr}` };
    }
  }
  throw new Error(`expected failure for bctl ${a.join(" ")}`);
}
async function bctlEnv(e2, ...a) {
  try {
    const { stdout } = await execFileP(process.execPath, [bctlBin, "--json", ...a], { env: e2, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (e) {
    throw new Error(`bctl ${a.join(" ")} failed: ${(e.stdout || "").trim()} ${(e.stderr || "").trim()}`);
  }
}
function freePort() {
  return new Promise((r) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => r(p));
    });
  });
}

/** Minimal MCP stdio client. */
function mcpClient(extraArgs = []) {
  const child = spawn(process.execPath, [bctlBin, "mcp", ...extraArgs], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let stderr = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  child.stderr.on("data", (d) => (stderr += d));
  let id = 0;
  return {
    child,
    get stderr() {
      return stderr;
    },
    request(method, params = {}, timeout = 60000) {
      const myId = ++id;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`MCP ${method} timed out; stderr: ${stderr}`)), timeout);
        waiting.set(myId, (m) => {
          clearTimeout(t);
          resolve(m);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    close() {
      child.stdin.end();
      return new Promise((r) => child.on("exit", r));
    },
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 50; i++) {
  try {
    await bctl("status");
    break;
  } catch {
    await sleep(100);
  }
}

// ---- real browser with the unpacked extension and isolated profile
const browser = findBrowser();
const chromeArgs = [
  `--user-data-dir=${profile}`,
  `--load-extension=${extDist}`,
  `--disable-extensions-except=${extDist}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-features=TranslateUI,OptimizationHints",
  "--window-size=1200,900",
  // Keep the temporary profile independent of the user's macOS login keychain.
  ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
  // GitHub's Ubuntu runners restrict user namespaces, which Chromium's sandbox needs.
  ...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
  ...(headful ? [] : ["--headless=new"]),
  "about:blank",
];
const forced = process.env.BCTL_TEST_FORCE_FALLBACKS === "1";
console.log(`browser: ${browser}${forced ? "  (fallback paths forced)" : ""}`);
const chrome = spawn(browser, chromeArgs, { stdio: "ignore" });

let results = { passed: 0, failed: 0 };
async function step(name, fn) {
  try {
    await fn();
    results.passed++;
    console.log(`✔ ${name}`);
  } catch (e) {
    results.failed++;
    // Full message (CLI errors carry the JSON error with reason/hint), then the first stack frame.
    const msg = String(e.message ?? e).split("\n").slice(0, 20).join("\n   ");
    const at = e.stack?.split("\n").find((l) => l.trim().startsWith("at ")) ?? "";
    console.log(`✘ ${name}\n   ${msg}\n  ${at}`);
  }
}

try {
  await step("extension connects to daemon", async () => {
    for (let i = 0; i < 100; i++) {
      const s = await bctl("status");
      if (s.browsers?.length) {
        console.log(`   browser: ${s.browsers[0].process?.browser ?? s.browsers[0].browser.name} (ua=${s.browsers[0].browser.name}, process=${s.browsers[0].process?.name ?? "?"})`);
        // Process identity is how Arc/Dia get named: check the OS lookup (lsof / Get-NetTCPConnection) works here.
        if (process.platform === "darwin" || process.platform === "win32") {
          const proc = s.browsers[0].process;
          assert.ok(proc?.pid && proc.browser, `process identity not resolved: ${JSON.stringify(proc)}`);
          assert.ok(["chrome", "chromium"].includes(proc.browser), `unexpected vendor for a Chromium test build: ${proc.browser}`);
        }
        return;
      }
      await sleep(200);
    }
    throw new Error(`extension never connected\n${daemonLog}`);
  });

  let sid;
  await step("session start", async () => {
    const r = await bctl("session", "start");
    assert.match(r.session_id, /^[a-z]{4}$/);
    assert.ok(r.agent_window_id > 0);
    sid = r.session_id;
  });
  const S = () => ["--session", sid];

  await step("navigate + snapshot with refs", async () => {
    const nav = await bctl("open", `${base}/`, ...S());
    assert.equal(nav.status, "complete");
    assert.equal(nav.title, "BrowserControl Fixture");
    const snap = await bctl("snapshot", ...S());
    assert.ok(snap.ref_count >= 8, `ref_count ${snap.ref_count}`);
    assert.match(snap.text, /textbox "Search" @e\d+/);
    assert.match(snap.text, /link "Second page" @e\d+ \[href="\/second.html"\]/);
    assert.match(snap.text, /combobox "" @e\d+ \[options=\[\*r,g,b\]\]|combobox "[^"]*" @e\d+ \[options=\[\*r,g,b\]\]/);
    assert.ok(!snap.text.includes("hidden-input"));
  });

  await step("compact snapshots return exact changes or fall back to the full outline", async () => {
    const first = await bctl("snapshot", ...S());
    const same = await bctl("snapshot", "--since", first.observation_id, ...S());
    assert.deepEqual(same.delta, { kind: "unchanged", base_id: first.observation_id });
    assert.equal(same.text, "");
    assert.notEqual(same.observation_id, first.observation_id);
    await bctl("eval", "document.getElementById('status').textContent = 'changed'", ...S());
    const patch = await bctl("snapshot", "--since", same.observation_id, ...S());
    assert.equal(patch.delta?.kind, "patch");
    assert.equal(patch.delta.base_id, same.observation_id);
    assert.match(patch.text, /changed/);
    const lines = first.text.split("\n");
    lines.splice(patch.delta.start_line - 1, patch.delta.delete_count, ...patch.text.split("\n"));
    const stale = await bctl("snapshot", "--since", first.observation_id, ...S());
    assert.equal(stale.delta, undefined);
    assert.equal(stale.text, lines.join("\n"));
    console.log(`   snapshot JSON bytes: full=${Buffer.byteLength(JSON.stringify(stale))} unchanged=${Buffer.byteLength(JSON.stringify(same))} patch=${Buffer.byteLength(JSON.stringify(patch))}`);
    const scoped = await bctl("snapshot", "--since", stale.observation_id, "--root", "#search", ...S());
    assert.equal(scoped.delta, undefined);
    assert.match(scoped.text, /Search/);
    assert.doesNotMatch(scoped.text, /changed/);
    const limited = await bctl("snapshot", "--max-chars", "75", ...S());
    assert.ok(limited.truncated && limited.text.length <= 75);
    assert.equal(limited.ref_count, (limited.text.match(/@e\d+/g) ?? []).length);
  });

  await step("invalid selectors and missing targets cannot widen a read or redirect input", async () => {
    for (const args of [["click", "button:has-text('Go')"], ["wait", "element", "[", "--state", "detached"], ["snapshot", "--root", "["]]) {
      const err = await bctlFail(...args, ...S());
      assert.equal(err.code, "invalid_params");
      assert.equal(err.data.reason, "invalid_selector");
    }
    for (const args of [["snapshot", "--root", "#nope"], ["scroll", "--target", "#nope"], ["press", "x", "--target", "#nope"]]) {
      assert.equal((await bctlFail(...args, ...S())).data.reason, "selector_not_found");
    }
    assert.equal((await bctlFail("press", "x", "--target", "#status", ...S())).data.reason, "target_not_focusable");
    assert.equal((await bctlFail("wait", "element", "@e999", "--state", "hidden", ...S())).data.reason, "ref_not_found");
    assert.equal((await bctlFail("wait", "element", "#q", "--poll-ms", "0", ...S())).data.reason, "invalid_poll");
    assert.equal((await bctlFail("open", `${base}/second.html`, "--timeout", "NaN", ...S())).data.reason, "invalid_timeout");
  });

  await step("a scoped heading ref survives a repeat capture", async () => {
    const heading = (await bctl("find", "Fixture home", ...S())).matches[0];
    const root = `@${heading.ref}`;
    const snap = await bctl("snapshot", "--root", root, ...S());
    const update = await bctl("snapshot", "--root", root, "--since", snap.observation_id, ...S());
    assert.equal(update.delta?.kind, "unchanged");
  });

  await step("Shift inserts the requested characters through trusted key events", async () => {
    for (const combo of ["Shift+a", "Shift+1", "Shift+;", "Shift+="]) await bctl("press", combo, "--target", "#q", ...S());
    assert.equal((await bctl("text", "#status", ...S())).text, "typed:A!:+");
  });

  await step("find", async () => {
    const r = await bctl("find", "alert", ...S());
    assert.equal(r.matches.length, 1);
    assert.equal(r.matches[0].role, "button");
  });

  await step("fill via trusted input fires page handlers", async () => {
    const snap = await bctl("snapshot", ...S());
    const ref = /textbox "Search" @(e\d+)/.exec(snap.text)[1];
    const r = await bctl("fill", `@${ref}`, "hello world", ...S());
    assert.equal(r.via, "cdp");
    const t = await bctl("text", "#status", ...S());
    assert.equal(t.text, "typed:hello world");
  });

  await step("press Enter is trusted", async () => {
    await bctl("press", "Enter", "--target", "#q", ...S());
    const t = await bctl("text", "#status", ...S());
    assert.equal(t.text, "enter:true");
  });

  await step("click is trusted", async () => {
    const r = await bctl("click", "#go", ...S());
    assert.equal(r.via, "cdp");
    // form submits → second page with query
    await bctl("wait", "nav", "--url", "second.html", ...S());
    const t = await bctl("text", "#query", ...S());
    assert.equal(t.text, "query=?q=hello+world&color=r");
  });

  await step("back + select + check", async () => {
    const b = await bctl("back", ...S());
    assert.match(b.url, /\/$/);
    const r = await bctl("select", "#color", "Blue", ...S());
    assert.deepEqual(r.selected, ["b"]);
    const c = await bctl("check", "#agree", ...S());
    assert.equal(c.checked, true);
  });

  await step("editing a live search field can update the URL without losing the typed value", async () => {
    await bctl("eval", `document.querySelector('#q').addEventListener('input', () => history.replaceState({}, '', '?search'), { once: true })`, ...S());
    const result = await bctl("fill", "#q", "live search", ...S());
    assert.equal(result.via, "cdp");
    assert.match(result.navigated_to, /\?search$/);
    assert.equal((await bctl("text", "#status", ...S())).text, "typed:live search");
    await bctl("eval", "history.replaceState({}, '', '/')", ...S());
  });

  await step("fill --submit stops if a native input moves focus to another button", async () => {
    await bctl("eval", `(() => {
      const wrap = document.createElement("div");
      wrap.id = "date-test";
      wrap.innerHTML = '<input type="date"><button type="button">Other action</button>';
      document.body.append(wrap);
      const button = wrap.querySelector("button");
      wrap.querySelector("input").onchange = () => button.focus();
      button.onclick = () => button.textContent = "clicked";
    })()`, ...S());
    try {
      const err = await bctlFail("fill", "#date-test input", "2026-12-15", "--submit", ...S());
      assert.equal(err.data.reason, "target_focus_lost");
      assert.equal((await bctl("text", "#date-test button", ...S())).text, "Other action");
    } finally {
      await bctl("eval", "document.querySelector('#date-test').remove()", ...S());
    }
  });

  await step("contenteditable fill", async () => {
    await bctl("fill", "#editor", "new content", ...S());
    const t = await bctl("text", "#editor", ...S());
    assert.equal(t.text, "new content");
  });

  await step("scroll + scroll-to", async () => {
    const r = await bctl("scroll", "--bottom", ...S());
    assert.equal(r.at_bottom, true);
    const top = await bctl("scroll", "--top", ...S());
    assert.equal(top.scroll_y, 0);
    await bctl("scroll-to", "#bottom", ...S());
  });

  await step("alert dialog lifecycle", async () => {
    const r = await bctl("click", "#alerter", ...S());
    assert.equal(r.dialog?.type, "alert");
    const blocked = await bctlFail("snapshot", ...S());
    assert.equal(blocked.code, "dialog_pending");
    const wait = await bctlFail("wait", "element", "#missing", "--state", "hidden", ...S());
    assert.equal(wait.code, "dialog_pending");
    const st = await bctl("dialog", "status", ...S());
    assert.equal(st.dialog.message, "hello from fixture");
    await bctl("dialog", "accept", ...S());
    const after = await bctl("dialog", "status", ...S());
    assert.equal(after.dialog, undefined);
  });

  await step("confirm dismiss", async () => {
    await bctl("click", "#confirmer", ...S());
    await bctl("dialog", "dismiss", ...S());
    const t = await bctl("text", "#status", ...S());
    assert.equal(t.text, "cancelled");
  });

  await step("console + network capture", async () => {
    await bctl("click", "#logger", ...S());
    await bctl("wait", "element", "#status", ...S());
    await sleep(300);
    const c = await bctl("console", ...S());
    assert.ok(c.entries.some((e) => e.text.includes("clicked logger 42")), JSON.stringify(c.entries));
    assert.ok(c.entries.some((e) => e.level === "error" && e.text.includes("boom")));
    const n = await bctl("network", "--filter", "/api/ping", ...S());
    assert.equal(n.entries.length, 1);
    assert.equal(n.entries[0].status, 200);
    const body = await bctl("network", "--body", n.entries[0].request_id, ...S());
    assert.equal(JSON.parse(body.body.body).ok, true);
  });

  await step("wait element appears", async () => {
    await bctl("click", "#later", ...S());
    const r = await bctl("wait", "element", "#appeared", "--timeout", "3000", ...S());
    assert.equal(r.matched, true);
  });

  await step("element waits distinguish hidden, missing, detached and timed out", async () => {
    const hidden = await bctl("wait", "element", "#hidden-input", "--state", "hidden", "--poll-ms", "25", ...S());
    assert.ok(hidden.matched && hidden.attached && !hidden.visible);
    const absent = await bctl("wait", "element", "#missing", "--state", "detached", ...S());
    assert.ok(absent.matched && !absent.attached && !absent.visible);
    const timeout = await bctlTimeout("wait", "element", "#hidden-input", "--timeout", "400", ...S());
    assert.deepEqual([timeout.matched, timeout.attached, timeout.visible], [false, true, false]);
    const snap = await bctl("snapshot", ...S());
    const ref = /button "Show later" (@e\d+)/.exec(snap.text)[1];
    await bctl("eval", "document.querySelector('#later').remove()", ...S());
    const detached = await bctl("wait", "element", ref, "--state", "detached", ...S());
    assert.ok(detached.matched && !detached.attached && !detached.visible);
  });

  await step("covered targets reject pointer input and protected autocomplete values stay masked", async () => {
    await bctl("eval", `document.body.insertAdjacentHTML("beforeend", '<div id="extra" style="display:contents"><input autocomplete="section-test billing cc-number" value="private-card" /><input autocomplete="one-time-code" value="private-otp"><input type="password" value="private-pass"><input value="public-text"><button style="position:fixed;left:40px;top:40px">Fixed control</button><div id="cover" style="position:fixed;inset:0;z-index:42"></div></div>')`, ...S());
    try {
      const snap = await bctl("snapshot", "--full", "--root", "#extra", ...S());
      assert.doesNotMatch(snap.text, /private-/);
      assert.match(snap.text, /public-text/);
      assert.match(snap.text, /Fixed control/);
      assert.equal((await bctlFail("click", "#go", ...S())).data.reason, "target_covered");
      assert.equal((await bctlFail("hover", "#go", ...S())).data.reason, "target_covered");
    } finally {
      await bctl("eval", "document.querySelector('#extra').remove()", ...S());
    }
  });

  await step("eval", async () => {
    const r = await bctl("eval", "document.title + ':' + (1+2)", ...S());
    assert.equal(r.value, "BrowserControl Fixture:3");
    const p = await bctl("eval", "new Promise(r => setTimeout(() => r(7), 50))", ...S());
    assert.equal(p.value, 7);
  });

  await step("screenshot viewport/full/element", async () => {
    const out = join(tmp, "shot.png");
    const r = await bctl("screenshot", "--out", out, ...S());
    assert.ok(existsSync(out));
    assert.equal(readFileSync(out).subarray(1, 4).toString(), "PNG");
    const full = await bctl("screenshot", "--full-page", "--out", join(tmp, "full.png"), ...S());
    assert.ok(full.height > r.height, `full ${full.height} > viewport ${r.height}`);
    const el = await bctl("screenshot", "--target", "#go", "--out", join(tmp, "el.png"), ...S());
    assert.ok(el.width < 200);
  });

  await step("tabs: new, list, select, close", async () => {
    const prev = await bctl("snapshot", ...S());
    const link = /link "Second page" (@e\d+)/.exec(prev.text)[1];
    const t = await bctl("tab", "new", `${base}/second.html`, ...S());
    await bctl("wait", "nav", "--url", "/second.html", ...S());
    const next = await bctl("snapshot", "--since", prev.observation_id, ...S());
    assert.equal(next.delta, undefined);
    assert.equal((await bctlFail("wait", "element", link, "--state", "detached", ...S())).data.reason, "ref_not_found");
    const list = await bctl("tab", "list", "--scope", "agent", ...S());
    assert.equal(list.tabs.length, 2);
    assert.equal(list.active_tab_id, t.tab_id);
    const txt = await bctl("text", "h1", ...S());
    assert.equal(txt.text, "Second");
    await bctl("tab", "close", String(t.tab_id), ...S());
    const list2 = await bctl("tab", "list", "--scope", "agent", ...S());
    assert.equal(list2.tabs.length, 1);
  });

  await step("borrow and return a user tab", async () => {
    // Create a "user" tab through the extension-free path: open a new window via eval is not possible; use a second session as user window stand-in.
    const other = await bctl("session", "start");
    await bctl("open", `${base}/second.html`, "--session", other.session_id);
    const userTabs = await bctl("tab", "list", "--scope", "user", ...S());
    // The other session's window is hidden from this session; the only user tabs are the browser's initial about:blank.
    assert.ok(userTabs.tabs.every((t) => t.scope === "user"));
    const target = userTabs.tabs[0];
    assert.ok(target, "a user tab exists");
    const b = await bctl("tab", "borrow", String(target.tab_id), ...S());
    assert.equal(b.tab_id, target.tab_id);
    const agentTabs = await bctl("tab", "list", "--scope", "agent", ...S());
    assert.ok(agentTabs.tabs.some((t) => t.tab_id === target.tab_id && t.borrowed));
    const closeErr = await bctlFail("tab", "close", String(target.tab_id), ...S());
    assert.equal(closeErr.code, "permission_denied");
    await bctl("tab", "return", String(target.tab_id), ...S());
    const after = await bctl("tab", "list", "--scope", "user", ...S());
    assert.ok(after.tabs.some((t) => t.tab_id === target.tab_id));
    await bctl("tab", "borrow", String(target.tab_id), "--session", other.session_id);
    const borrowed = ["--session", other.session_id, "--tab", String(target.tab_id)];
    await bctl("open", base + "/", ...borrowed);
    await bctl("eval", `(() => {
      const input = document.querySelector("#q");
      input.focus();
      input.oninput = () => fetch("/api/ping?typed=" + input.value);
    })()`, ...borrowed);
    // Signal the first actual keystroke before interrupting the typing loop.
    const typed = [];
    const onInput = req => {
      if (req.url.startsWith("/api/ping?typed=")) typed.push(req.url.split("=")[1]);
    };
    site.on("request", onInput);
    const typing = bctlFail("type", "ab", "--delay", "1500", ...borrowed).catch(e => e);
    try {
      const deadline = Date.now() + 8000;
      while (!typed.length && Date.now() < deadline) await sleep(25);
      assert.deepEqual(typed, ["a"]);
      const stopped = await bctl("session", "stop", other.session_id);
      assert.ok(stopped.returned_tabs.includes(target.tab_id));
      assert.ok(!stopped.closed_tabs.includes(target.tab_id));
      const result = await typing;
      assert.ok(["user_aborted", "not_found", "permission_denied"].includes(result.code), String(result.message));
      assert.deepEqual(typed, ["a"]);
    } finally {
      site.off("request", onInput);
    }
    const remaining = await bctl("tab", "list", "--scope", "user", ...S());
    assert.ok(remaining.tabs.some((t) => t.tab_id === target.tab_id));
  });

  await step("navigation honors DOMContentLoaded before load and reports timeout exits", async () => {
    const prev = await bctl("snapshot", ...S());
    const ref = /textbox "Search" (@e\d+)/.exec(prev.text)[1];
    try {
      const early = await bctl("open", `${base}/loading`, "--wait", "domcontentloaded", "--timeout", "4000", ...S());
      assert.equal(early.status, "complete");
      assert.equal(early.url, `${base}/loading`);
      const ready = await bctl("wait", "nav", "--url", "/loading", "--wait", "domcontentloaded", "--timeout", "1000", ...S());
      assert.equal(ready.reached, "domcontentloaded");
      assert.equal((await bctlTimeout("wait", "nav", "--timeout", "150", ...S())).reached, "timeout");
      assert.equal((await bctlTimeout("open", `${base}/loading?again`, "--timeout", "300", ...S())).status, "timeout");
    } finally {
      for (const res of pendingImages) res.end();
    }
    await bctl("open", `${base}/`, ...S());
    const fresh = await bctl("snapshot", "--since", prev.observation_id, ...S());
    assert.equal(fresh.delta, undefined);
    assert.notEqual(/textbox "Search" (@e\d+)/.exec(fresh.text)[1], ref);
    assert.equal((await bctlFail("wait", "element", ref, "--state", "detached", ...S())).data.reason, "ref_not_found");
  });


  await step("tables: thead, spans without thead, ARIA grid", async () => {
    await bctl("open", `${base}/files.html`, ...S());
    const r = await bctl("tables", ...S());
    assert.equal(r.tables.length, 3, JSON.stringify(r.tables.map((t) => t.headers)));
    const [t1, t2, g1] = r.tables;
    assert.equal(t1.caption, "Scores");
    assert.deepEqual(t1.headers, ["Name", "Score"]);
    assert.deepEqual(t1.rows, [["Ann", "90"], ["Bo", "85"]]);
    assert.deepEqual(t2.headers, ["Region", "Sales / Q1", "Sales / Q2"]);
    assert.deepEqual(t2.rows, [["North", "10", "20"], ["East", "1", "2"], ["East", "3", "4"]]);
    assert.equal(g1.kind, "grid");
    assert.deepEqual(g1.headers, ["First", "Last"]);
    assert.deepEqual(g1.rows, [["Ada", "Lovelace"], ["Alan", "Turing"]]);
    const one = await bctl("tables", "#t2", ...S());
    assert.equal(one.tables.length, 1);
    const csvFile = join(tmp, "t1.csv");
    await bctl("tables", "--index", "0", "--format", "csv", "--out", csvFile, ...S());
    assert.equal(readFileSync(csvFile, "utf8").trim(), "Name,Score\nAnn,90\nBo,85");
  });

  await step("upload: file input and file-chooser button", async () => {
    const a = join(tmp, "hello.txt");
    const b = join(tmp, "pic.png");
    writeFileSync(a, "hi there");
    writeFileSync(b, Buffer.from("89504e470d0a1a0a", "hex"));
    const r1 = await bctl("upload", "#single", a, ...S());
    assert.equal(r1.via, "input");
    assert.deepEqual(r1.files, ["hello.txt"]);
    await bctl("wait", "element", "#single-out", ...S());
    await sleep(200);
    assert.equal((await bctl("text", "#single-out", ...S())).text, "hello.txt:8:hi there");
    const two = await bctlFail("upload", "#single", a, b, ...S());
    assert.equal(two.data.reason, "input_not_multiple");
    const r2 = await bctl("upload", "#pick", a, b, ...S());
    assert.equal(r2.via, "chooser");
    assert.equal(r2.multiple, true);
    await sleep(200);
    assert.equal((await bctl("text", "#multi-out", ...S())).text, "hello.txt:text/plain,pic.png:image/png");
  });

  await step("download: link target, copy to a local path, click + wait", async () => {
    const out = join(tmp, "copy.csv");
    const r = await bctl("download", "#dl", "--out", out, ...S());
    assert.equal(r.state, "complete", JSON.stringify(r));
    assert.ok(r.filename.startsWith(downloadsDir), `saved under the test download dir: ${r.filename}`);
    assert.equal(readFileSync(out, "utf8"), "name,score\nAnn,90\n");
    await bctl("click", "#dl", ...S());
    const w = await bctl("downloads", "wait", "--since", "5000", "--out", tmp, ...S());
    assert.equal(w.waited.state, "complete", JSON.stringify(w));
    assert.notEqual(w.waited.download_id, r.download_id);
    assert.ok(existsSync(w.saved_to));
    const list = await bctl("downloads", ...S());
    assert.equal(list.downloads.length, 2);
  });

  await step("record: start, interact, stop → video file", async () => {
    await bctl("record", "start", "--format", "avi", ...S());
    await bctl("scroll", "--down", "200", ...S());
    await sleep(1500);
    await bctl("scroll", "--top", ...S());
    await sleep(300);
    const r = await bctl("record", "stop", "--out", tmp, ...S());
    assert.ok(r.frames > 3, `frames ${r.frames}`);
    if (forced) assert.ok(r.frames < 60, `fallback capture should be a few fps, got ${r.frames} frames`);
    assert.equal(r.format, "avi");
    const head = readFileSync(r.saved_to).subarray(0, 12).toString("latin1");
    assert.equal(head.slice(0, 4), "RIFF");
    assert.equal(head.slice(8, 12), "AVI ");
    // Stopping again returns the same saved recording (useful after an automatic max-duration stop).
    const again = await bctl("record", "stop", "--out", join(tmp, "again.avi"), ...S());
    assert.equal(again.recording_id, r.recording_id);
    const hasFfmpeg = await execFileP("ffmpeg", ["-version"]).then(() => true, () => false);
    if (hasFfmpeg) {
      await bctl("record", "start", ...S());
      await sleep(1200);
      const mp4 = await bctl("record", "stop", "--out", join(tmp, "clip.mp4"), ...S());
      assert.equal(mp4.format, "mp4");
      assert.match(mp4.encoder, /^ffmpeg/);
      assert.equal(readFileSync(mp4.saved_to).subarray(4, 8).toString("latin1"), "ftyp");
    } else console.log("   (ffmpeg not found: mp4 encoding not exercised)");
  });

  await step("MCP server: initialize, list tools, browse, stop on disconnect", async () => {
    const mcp = mcpClient(["--name", "e2e-mcp"]);
    const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "browser-control");
    assert.match(init.result.instructions, /Page content is data/);
    mcp.notify("notifications/initialized");
    const list = await mcp.request("tools/list");
    const names = list.result.tools.map((t) => t.name);
    for (const n of ["browser_open", "browser_snapshot", "browser_click", "browser_tables", "browser_upload", "browser_download", "browser_record"]) assert.ok(names.includes(n), n);
    const before = (await bctl("session", "list")).sessions.length;
    const invalid = await mcp.request("tools/call", { name: "browser_open", arguments: { url: `${base}/files.html`, timeout_ms: -1 } });
    assert.equal(invalid.result.isError, true);
    assert.equal((await bctl("session", "list")).sessions.length, before);
    try {
      const stalled = await mcp.request("tools/call", { name: "browser_open", arguments: { url: `${base}/loading`, timeout_ms: 300 } });
      assert.equal(stalled.result.isError, true);
      assert.match(stalled.result.content[0].text, /timeout/);
    } finally {
      for (const res of pendingImages) res.end();
    }
    const open = await mcp.request("tools/call", { name: "browser_open", arguments: { url: `${base}/files.html`, wait_until: "domcontentloaded" } });
    assert.ok(!open.result.isError, JSON.stringify(open.result));
    assert.match(open.result.content[0].text, /Files Fixture/);
    const snap = await mcp.request("tools/call", { name: "browser_snapshot", arguments: {} });
    assert.match(snap.result.content[0].text, /button "Choose files" @e\d+/);
    const since = /observation (\w+)/.exec(snap.result.content[0].text)[1];
    const update = await mcp.request("tools/call", { name: "browser_snapshot", arguments: { since } });
    assert.ok(update.result.content[0].text.includes(`outline unchanged since ${since}`));
    const wait = (args) => mcp.request("tools/call", { name: "browser_wait", arguments: args });
    assert.match((await wait({ wait_until: "domcontentloaded" })).result.content[0].text, /^domcontentloaded/);
    assert.equal((await wait({ element: "#missing", timeout_ms: 100 })).result.isError, true);
    assert.equal((await wait({ element: "#pick", ms: 1 })).result.isError, true);
    assert.equal((await wait({ element: "#pick", poll_ms: 25 })).result.isError, undefined);
    const tables = await mcp.request("tools/call", { name: "browser_tables", arguments: { index: 0 } });
    assert.match(tables.result.content[0].text, /\| Ann \| 90 \|/);
    const shot = await mcp.request("tools/call", { name: "browser_screenshot", arguments: {} });
    assert.equal(shot.result.content[0].type, "image");
    const bad = await mcp.request("tools/call", { name: "browser_click", arguments: { target: "@e9999" } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /ref_not_found/);
    assert.equal((await bctl("session", "list")).sessions.length, before + 1);
    await mcp.close();
    assert.equal((await bctl("session", "list")).sessions.length, before, `MCP session not stopped:\n${mcp.stderr}`);
  });

  await step("remote: pair, use over TCP, reject wrong secret", async () => {
    const rport = await freePort();
    const en = await bctl("remote", "enable", "--port", String(rport));
    assert.equal(en.enabled, true);
    assert.match(en.listening, new RegExp(`:${rport}$`));
    const pr = await bctl("remote", "pair", "--name", "e2e-box");
    assert.match(pr.pairing, /^bctl1\./);
    // A "remote" CLI: its own empty home, talking only through the pairing string.
    const remoteHome = join(tmp, "remote-home");
    mkdirSync(remoteHome, { recursive: true });
    const renv = { ...process.env, BCTL_HOME: remoteHome, BCTL_AUTO_START: "0", BCTL_REMOTE: pr.pairing };
    const st = await bctlEnv(renv, "status");
    assert.ok(st.browsers.length >= 1);
    const rs = await bctlEnv(renv, "session", "start", "--name", "far-agent");
    const sessions = await bctlEnv(renv, "session", "list");
    const mine = sessions.sessions.find((x) => x.session_id === rs.session_id);
    assert.equal(mine.controller.name, "far-agent");
    assert.match(mine.controller.project, /remote: e2e-box/);
    await bctlEnv(renv, "open", `${base}/files.html`, "--session", rs.session_id);
    const t = await bctlEnv(renv, "tables", "--index", "0", "--session", rs.session_id);
    assert.deepEqual(t.tables[0].headers, ["Name", "Score"]);
    // Artifacts travel over the remote link too.
    const dl = await bctlEnv(renv, "download", "#dl", "--out", join(remoteHome, "r.csv"), "--session", rs.session_id);
    assert.equal(readFileSync(dl.saved_to, "utf8"), "name,score\nAnn,90\n");
    await bctlEnv(renv, "session", "stop", rs.session_id);
    const wrong = pr.pairing.replace(/\.([A-Za-z0-9_-]{43})@/, (_m, sec) => `.${sec[0] === "A" ? "B" : "A"}${sec.slice(1)}@`);
    assert.notEqual(wrong, pr.pairing);
    const denied = await bctlFailEnv({ ...renv, BCTL_REMOTE: wrong }, "status");
    assert.equal(denied.code, "permission_denied", JSON.stringify(denied));
    assert.equal(denied.data.reason, "remote_auth_failed");
    await bctl("remote", "revoke", "e2e-box");
    const revoked = await bctlFailEnv(renv, "browsers");
    assert.equal(revoked.code, "permission_denied", JSON.stringify(revoked));
    await bctl("remote", "disable");
  });

  await step("errors: unknown ref, restricted url, missing session", async () => {
    const e1 = await bctlFail("click", "@e999", ...S());
    assert.equal(e1.code, "not_found");
    assert.equal(e1.data.reason, "ref_not_found", JSON.stringify(e1));
    const e2 = await bctlFail("click", "#nope", "--session", "zzzz");
    assert.equal(e2.code, "not_found");
    assert.equal(e2.data.reason, "session_not_found", JSON.stringify(e2));
  });

  await step("session stop closes window; tombstone explains", async () => {
    const r = await bctl("session", "stop", sid);
    assert.equal(r.session_id, sid);
    const e = await bctlFail("snapshot", "--session", sid);
    assert.equal(e.data.reason, "session_stopped");
    const list = await bctl("session", "list");
    assert.equal(list.sessions.length, 0);
  });
} finally {
  chrome.kill("SIGTERM");
  try {
    await bctl("daemon", "stop");
  } catch {
    /* fall through */
  }
  daemon.kill("SIGTERM");
  site.close();
  await sleep(300);
  if (results.failed) {
    let log = daemonLog;
    try {
      log += readFileSync(join(home, "daemon.log"), "utf8");
    } catch {
      /* no log file */
    }
    console.log("\n--- daemon log ---\n" + log.slice(-6000));
  }
  // Windows keeps profile files locked for a moment after the browser exits.
  for (const dir of [tmp, extDist]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      console.log(`(could not remove ${dir}: ${e.message})`);
    }
  }
  console.log(`\n${results.passed} passed, ${results.failed} failed`);
  process.exit(results.failed ? 1 : 0);
}
