// Tool dispatcher: maps `tool.*` methods to browser operations. Reads go through
// chrome.scripting (page-agent); trusted input and captures go through CDP, with a DOM fallback.
import {
  type ActionResult,
  type CheckParams,
  type ClickParams,
  type ConsoleParams,
  type ConsoleResult,
  type CookiesParams,
  type CookiesResult,
  type DownloadParams,
  type DownloadResult,
  type DownloadsParams,
  type DownloadsResult,
  type DialogHandleParams,
  type DialogHandleResult,
  type DialogStatusResult,
  type EvaluateParams,
  type EvaluateResult,
  type FillParams,
  type FindParams,
  type FindResult,
  type GetHtmlParams,
  type GetHtmlResult,
  type GetTextParams,
  type GetTextResult,
  type HistoryParams,
  type NavigateParams,
  type NavigateResult,
  type NetworkParams,
  type NetworkResult,
  type PdfParams,
  type PdfResult,
  type PressParams,
  type RpcError,
  rpcError,
  type ScreenshotParams,
  type ScreenshotResult,
  type ScrollParams,
  type ScrollResult,
  type SelectParams,
  type SelectResult,
  type SessionScoped,
  type SnapshotParams,
  type SnapshotResult,
  type TabCreateParams,
  type TabCreateResult,
  type TabIdParams,
  type TabInfo,
  type TabListParams,
  type TabListResult,
  type TablesParams,
  type TablesResult,
  type TabScoped,
  type ToolRecordStartParams,
  type UploadParams,
  type UploadResult,
  type ToolSessionStartParams,
  type ToolSessionStartResult,
  type ToolSessionStopResult,
  type TypeParams,
  type WaitForElementParams,
  waitOptionsError,
  type WaitForNavigationParams,
  type WaitForNavigationResult,
  type WindowResizeParams,
} from "@browser-control/protocol";
import { Cdp, CdpError } from "./cdp";
import type { DownloadTracker } from "./downloads";
import type { Recorder } from "./recorder";
import { parseKeyCombo } from "./keys";
import { waitForElement } from "./element-wait";
import { waitForNavigation } from "./navigation";
import { SnapshotHistory } from "./snapshots";
import { pageAgent, type PageOp } from "./page-agent";
import { isRestrictedUrl, type Session, SessionManager, TabError } from "./sessions";

export class ToolError extends Error {
  constructor(readonly rpc: RpcError) {
    super(rpc.message);
  }
}
function fail(code: RpcError["code"], message: string, reason?: string, hint?: string): never {
  throw new ToolError(rpcError(code, message, { ...(reason ? { reason } : {}), ...(hint ? { hint } : {}) }));
}

export type ToolHandler = (params: unknown) => Promise<unknown>;

export interface ToolDeps {
  sessions: SessionManager;
  cdp: Cdp;
  downloads: DownloadTracker;
  recorder: Recorder;
  notifyControlled: (tabId: number, sessionId: string | null) => void;
}

declare const __BCTL_FORCE_FALLBACKS__: boolean;
const FORCE_FALLBACKS = typeof __BCTL_FORCE_FALLBACKS__ === "boolean" && __BCTL_FORCE_FALLBACKS__;

// Runs in the page's main world via Runtime.callFunctionOn with `this` = the <input type=file>.
const SET_FILES_FN = `function (files) {
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.mime || "application/octet-stream", lastModified: Date.now() }));
  }
  this.files = dt.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { names: Array.from(this.files || []).map((f) => f.name) };
}`;

/**
 * Runs in the page's MAIN world. While armed, the next input.click()/showPicker() on a file input
 * marks that input instead of opening a native picker; bctl then sets the files on it.
 */
function armFileChooserHook(nonce: string): void {
  type Hook = { armed: string | null; click: HTMLInputElement["click"]; picker?: HTMLInputElement["showPicker"] };
  const w = window as unknown as { __bctlChooser?: Hook };
  if (!w.__bctlChooser) {
    const proto = HTMLInputElement.prototype;
    const hook: Hook = { armed: null, click: proto.click, picker: proto.showPicker };
    w.__bctlChooser = hook;
    const take = (el: HTMLInputElement): boolean => {
      if (!hook.armed || el.type.toLowerCase() !== "file") return false;
      el.setAttribute("data-bctl-chooser", hook.armed);
      hook.armed = null;
      return true;
    };
    proto.click = function (this: HTMLInputElement) {
      if (!take(this)) hook.click.call(this);
    };
    if (hook.picker) {
      proto.showPicker = function (this: HTMLInputElement) {
        if (!take(this)) hook.picker!.call(this);
      };
    }
  }
  w.__bctlChooser.armed = nonce;
}

/** Restore the page's own input.click()/showPicker() and clear the marker. */
function disarmFileChooserHook(nonce: string): void {
  type Hook = { armed: string | null; click: HTMLInputElement["click"]; picker?: HTMLInputElement["showPicker"] };
  const w = window as unknown as { __bctlChooser?: Hook };
  const hook = w.__bctlChooser;
  if (hook) {
    HTMLInputElement.prototype.click = hook.click;
    if (hook.picker) HTMLInputElement.prototype.showPicker = hook.picker;
    delete w.__bctlChooser;
  }
  document.querySelector(`[data-bctl-chooser="${nonce}"]`)?.removeAttribute("data-bctl-chooser");
}

export function buildTools(deps: ToolDeps): Record<string, ToolHandler> {
  const { sessions, cdp, downloads, recorder } = deps;
  const observations = new WeakMap<Session, SnapshotHistory>();
  const nextRefs = new WeakMap<Session, number>();

  function session(p: SessionScoped): Session {
    const s = sessions.get(p?.session_id);
    if (!s) fail("not_found", `session ${p?.session_id} not found`, "session_not_found", "start a session with `bctl session start --json`");
    return s;
  }
  async function tab(p: TabScoped): Promise<{ s: Session; tab: chrome.tabs.Tab; tabId: number }> {
    const s = session(p);
    try {
      const t = await sessions.resolveTab(s, p.tab_id);
      return { s, tab: t, tabId: t.id! };
    } catch (e) {
      if (e instanceof TabError) fail(e.code, e.message, e.reason);
      throw e;
    }
  }
  function assertScriptable(t: chrome.tabs.Tab): void {
    if (isRestrictedUrl(t.url)) fail("unsupported", `tab ${t.id} is a restricted page (${t.url}); navigate to an http(s) page first`, "restricted_tab_url");
  }
  async function assertNoDialog(tabId: number): Promise<void> {
    const d = cdp.pendingDialog(tabId);
    if (d) fail("dialog_pending", `a ${d.type} dialog is open: ${JSON.stringify(d.message)}`, "dialog_pending", "decide it with `bctl dialog accept|dismiss` before continuing; never repeat the action");
  }

  // Run the page agent in the tab's isolated world.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function page<T = any>(t: chrome.tabs.Tab, op: PageOp, args: Record<string, unknown> = {}): Promise<T> {
    assertScriptable(t);
    await assertNoDialog(t.id!);
    const owner = sessions.byWindow(t.windowId);
    if (!owner) fail("permission_denied", "tab is no longer controlled", "tab_not_controlled");
    let results: chrome.scripting.InjectionResult[];
    try {
      results = await withTimeout(
        chrome.scripting.executeScript({ target: { tabId: t.id! }, func: pageAgent, args: [op, args, owner.id, nextRefs.get(owner) ?? 1], world: "ISOLATED", injectImmediately: true }),
        15_000,
        `page script ${op}`,
      );
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/cannot access|restricted|chrome:\/\/|web store|extensions gallery/i.test(msg)) fail("unsupported", `cannot script tab ${t.id}: ${msg}`, "restricted_tab_url");
      if (/timed out/i.test(msg)) {
        const d = cdp.pendingDialog(t.id!);
        if (d) fail("dialog_pending", `a ${d.type} dialog is open: ${JSON.stringify(d.message)}`, "dialog_pending");
        fail("timeout", msg, "renderer_timeout", "the page may be hung or showing a native dialog; try `bctl dialog status` or reload");
      }
      fail("internal", `page script failed: ${msg}`, "script_failed");
    }
    const r = results[0]?.result as T & { nextRef?: number; targetError?: string; error?: string };
    if (!r) fail("internal", `no result for ${op} in tab ${t.id}`, "script_failed");
    if (r.error) fail("internal", r.error);
    if (r.targetError) {
      const target = op === "snapshot" ? args.root : args.target;
      if (r.targetError === "invalid_selector") fail("invalid_params", `invalid CSS selector: ${target}`, r.targetError, "use standard CSS or a ref from bctl snapshot");
      const isRef = r.targetError === "ref_not_found";
      fail("not_found", `${isRef ? "ref" : "selector"} ${target} not found in tab ${t.id}`, r.targetError,
        isRef ? "refs expire on navigation; run `bctl snapshot` again" : "check the selector with `bctl snapshot` or `bctl find`");
    }
    if (r.nextRef !== undefined) nextRefs.set(owner, r.nextRef);
    return r;
  }

  async function resolveTarget(t: chrome.tabs.Tab, target: string) {
    if (!target) fail("invalid_params", "expected a ref or CSS selector", "invalid_target");
    const r = await page(t, "resolve", { target });
    return r as { x: number; y: number; width: number; height: number; visible: boolean; tag: string; description: string; disabled: boolean; covered: boolean };
  }

  function checkPointerTarget(r: Awaited<ReturnType<typeof resolveTarget>>): void {
    if (!r.visible) fail("unsupported", `${r.description} is hidden or outside the viewport`, "target_hidden");
    if (r.covered) fail("unsupported", `${r.description} is covered by another element`, "target_covered", "inspect the page for a dialog or overlay before continuing");
  }

  async function navigatedTo(t: chrome.tabs.Tab): Promise<string | undefined> {
    const after = await chrome.tabs.get(t.id!).catch(() => null);
    return after?.url && after.url !== t.url ? after.url : undefined;
  }

  /** Returns true when a dialog opened mid-sequence (remaining events are skipped). */
  async function cdpMouse(tabId: number, x: number, y: number, opts: { button?: string; clickCount?: number; modifiers?: number }): Promise<boolean> {
    const button = opts.button ?? "left";
    const clickCount = opts.clickCount ?? 1;
    const modifiers = opts.modifiers ?? 0;
    if ((await cdp.sendOrDialog(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers })).dialog) return true;
    for (let i = 1; i <= clickCount; i++) {
      if ((await cdp.sendOrDialog(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers })).dialog) return true;
      if ((await cdp.sendOrDialog(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers })).dialog) return true;
    }
    return false;
  }

  async function pressKey(tabId: number, combo: string): Promise<boolean> {
    const { modifiers, spec } = parseKeyCombo(combo);
    const base = { modifiers, key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
    if ((await cdp.sendOrDialog(tabId, "Input.dispatchKeyEvent", { type: spec.text ? "keyDown" : "rawKeyDown", ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) })).dialog) return true;
    if ((await cdp.sendOrDialog(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base })).dialog) return true;
    return false;
  }

  function cdpUnavailable(e: unknown): boolean {
    return e instanceof CdpError && (e.reason === "cdp_attach_denied" || e.reason === "cdp_attach_failed" || e.reason === "debugger_conflict");
  }

  function validateWait(method: string, params: unknown): void {
    const error = waitOptionsError(method, params as Record<string, unknown>);
    if (error) throw new ToolError(error);
  }

  async function checkNavigationTab(s: Session, t: chrome.tabs.Tab): Promise<void> {
    if (!sessions.canControl(s, t)) fail("permission_denied", "tab left the session during navigation", "tab_not_controlled");
    await assertNoDialog(t.id!);
  }

  async function navigate(p: HistoryParams, dispatch: (id: number) => Promise<chrome.tabs.Tab | void>,
    waitUntil: NavigateParams["wait_until"] = "load", url?: string): Promise<NavigateResult> {
    validateWait("tool.navigate", p);
    const { s, tab: t, tabId } = await tab(p);
    await assertNoDialog(tabId);
    const result = await waitForNavigation(t, {
      timeoutMs: p.timeout_ms ?? 30_000, waitUntil,
      dispatch: () => dispatch(tabId), checkTab: (current) => checkNavigationTab(s, current),
    });
    if (!result) fail("not_found", `tab ${tabId} closed during navigation`, "tab_closed");
    const after = result.tab;
    const pending = waitUntil === "none" || result.status === "timeout";
    return {
      tab_id: tabId, status: result.status,
      url: (pending ? after.pendingUrl ?? url : undefined) ?? after.url ?? "",
      title: pending && (after.pendingUrl || (url && after.url !== url)) ? undefined : after.title,
    };
  }

  const tools: Record<string, ToolHandler> = {
    // ----------------------------------------------------------------------- sessions
    async "tool.session_start"(raw) {
      const p = raw as ToolSessionStartParams;
      let s: Session;
      try {
        s = await sessions.create({ id: p.session_id, focused: p.focused, width: p.width, height: p.height, incognito: p.incognito, controller: p.controller });
      } catch (e) {
        fail("permission_denied", String((e as Error).message), "window_create_failed");
      }
      if (s.activeTabId != null) deps.notifyControlled(s.activeTabId, s.id);
      return { agent_window_id: s.windowId, active_tab_id: s.activeTabId ?? -1 } satisfies ToolSessionStartResult;
    },
    async "tool.session_stop"(raw) {
      const p = raw as SessionScoped;
      const s = sessions.get(p.session_id);
      if (!s) return { returned_tabs: [], closed_tabs: [] } satisfies ToolSessionStopResult;
      s.interruptCount++;
      await recorder.stop(s.id).catch(() => undefined);
      const tabs = await sessions.controlledTabs(s);
      for (const t of tabs) if (t.id !== undefined) await cdp.detach(t.id);
      for (const id of s.borrowed.keys()) {
        await cdp.detach(id);
        deps.notifyControlled(id, null);
      }
      const borrowed = [...s.borrowed.keys()];
      const r = await sessions.destroy(p.session_id);
      const unreturned = borrowed.filter((id) => !r.returned.includes(id));
      // If a return failed, the former Agent Window stays open without control badges.
      if (!r.closed.length) for (const t of tabs) if (t.id !== undefined) deps.notifyControlled(t.id, null);
      return { returned_tabs: r.returned, closed_tabs: r.closed, ...(unreturned.length ? { unreturned_tabs: unreturned } : {}) } satisfies ToolSessionStopResult;
    },

    // ----------------------------------------------------------------------- tabs / window
    async "tool.tab_list"(raw) {
      const p = raw as TabListParams;
      const s = session(p);
      const scope = p.scope ?? "all";
      const all = await chrome.tabs.query({});
      const out: TabInfo[] = [];
      for (const t of all) {
        if (t.id === undefined || t.windowId === undefined) continue;
        const inAgent = t.windowId === s.windowId;
        const otherAgent = !inAgent && sessions.byWindow(t.windowId) !== undefined;
        if (otherAgent || (inAgent && !sessions.canControl(s, t))) continue;
        const tabScope: "user" | "agent" = inAgent ? "agent" : "user";
        if (scope === "agent" && tabScope !== "agent") continue;
        if (scope === "user" && tabScope !== "user") continue;
        out.push({ tab_id: t.id, window_id: t.windowId, title: t.title, url: t.url, active: t.active, scope: tabScope, ...(s.borrowed.has(t.id) ? { borrowed: true } : {}) });
      }
      return { tabs: out, active_tab_id: s.activeTabId ?? undefined } satisfies TabListResult;
    },
    async "tool.tab_create"(raw) {
      const p = raw as TabCreateParams;
      const s = session(p);
      const t = await chrome.tabs.create({ windowId: s.windowId, url: p.url ?? "about:blank", active: p.active ?? true });
      if (t.id === undefined) fail("internal", "tab create returned no id");
      if (p.active ?? true) s.activeTabId = t.id;
      deps.notifyControlled(t.id, s.id);
      return { tab_id: t.id } satisfies TabCreateResult;
    },
    async "tool.tab_close"(raw) {
      const p = raw as TabIdParams;
      const { s, tabId } = await tab(p);
      if (s.borrowed.has(tabId)) fail("permission_denied", `tab ${tabId} is borrowed; return it instead of closing`, "borrowed_tab_close");
      await cdp.detach(tabId);
      await chrome.tabs.remove(tabId);
      if (s.activeTabId === tabId) s.activeTabId = null;
      return { tab_id: tabId };
    },
    async "tool.tab_select"(raw) {
      const p = raw as TabIdParams;
      const { s, tabId } = await tab(p);
      await chrome.tabs.update(tabId, { active: true });
      s.activeTabId = tabId;
      return { tab_id: tabId };
    },
    async "tool.tab_borrow"(raw) {
      const p = raw as TabIdParams;
      const s = session(p);
      try {
        const r = await sessions.borrowTab(s, p.tab_id);
        deps.notifyControlled(p.tab_id, s.id);
        return { tab_id: p.tab_id, from_window_id: r.fromWindowId, title: r.tab.title, url: r.tab.url };
      } catch (e) {
        fail("permission_denied", String((e as Error).message), "borrow_failed");
      }
    },
    async "tool.tab_return"(raw) {
      const p = raw as TabIdParams;
      const s = session(p);
      try {
        recorder.end(p.tab_id, "tab_returned");
        await cdp.detach(p.tab_id);
        const w = await sessions.returnTab(s, p.tab_id);
        deps.notifyControlled(p.tab_id, null);
        return { tab_id: p.tab_id, window_id: w };
      } catch (e) {
        fail("not_found", String((e as Error).message), "return_failed");
      }
    },
    async "tool.window_resize"(raw) {
      const p = raw as WindowResizeParams;
      const s = session(p);
      await chrome.windows.update(s.windowId, { width: p.width, height: p.height, state: "normal" });
      const w = await chrome.windows.get(s.windowId);
      return { window_id: s.windowId, width: w.width, height: w.height };
    },

    // ----------------------------------------------------------------------- navigation
    async "tool.navigate"(raw) {
      const p = raw as NavigateParams;
      let url = p.url.trim();
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
      return navigate(p, (id) => chrome.tabs.update(id, { url }), p.wait_until, url);
    },
    async "tool.navigate_back"(raw) {
      return navigate({ timeout_ms: 15_000, ...(raw as HistoryParams) }, (id) => chrome.tabs.goBack(id));
    },
    async "tool.navigate_forward"(raw) {
      return navigate({ timeout_ms: 15_000, ...(raw as HistoryParams) }, (id) => chrome.tabs.goForward(id));
    },
    async "tool.reload"(raw) {
      return navigate(raw as HistoryParams, (id) => chrome.tabs.reload(id));
    },

    // ----------------------------------------------------------------------- reads
    async "tool.snapshot"(raw) {
      const p = raw as SnapshotParams;
      if (p.max_chars !== undefined && (!Number.isSafeInteger(p.max_chars) || p.max_chars < 1)) fail("invalid_params", "max_chars must be a positive integer", "invalid_max_chars");
      const { s, tab: t, tabId } = await tab(p);
      const r = await page(t, "snapshot", { mode: p.mode ?? "interactive", max_chars: p.max_chars ?? 40_000, root: p.root });
      const dialog = cdp.pendingDialog(tabId);
      const history = observations.get(s) ?? new SnapshotHistory();
      observations.set(s, history);
      return history.capture(p, {
        tab_id: tabId, url: r.url, title: r.title, observation_id: r.observation_id,
        text: r.text, ref_count: r.refCount, truncated: r.truncated, ...(dialog ? { dialog } : {}),
      } satisfies SnapshotResult, r.previousId);
    },
    async "tool.find"(raw) {
      const p = raw as FindParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "find", { query: p.query, limit: p.limit ?? 20 });
      return { tab_id: tabId, observation_id: r.observation_id, matches: r.matches } satisfies FindResult;
    },
    async "tool.get_html"(raw) {
      const p = raw as GetHtmlParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "get_html", { target: p.target, outer: p.outer, max_chars: p.max_chars });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "selector_not_found");
      return { tab_id: tabId, html: r.html, truncated: r.truncated } satisfies GetHtmlResult;
    },
    async "tool.get_text"(raw) {
      const p = raw as GetTextParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "get_text", { target: p.target, max_chars: p.max_chars });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "selector_not_found");
      return { tab_id: tabId, url: r.url, title: r.title, text: r.text, truncated: r.truncated } satisfies GetTextResult;
    },
    async "tool.screenshot"(raw) {
      const p = raw as ScreenshotParams;
      const { tab: t, tabId } = await tab(p);
      const format = p.format ?? "png";
      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      if (p.target) {
        const r = await resolveTarget(t, p.target);
        clip = { x: Math.max(0, r.x - r.width / 2), y: Math.max(0, r.y - r.height / 2), width: Math.max(1, r.width), height: Math.max(1, r.height), scale: 1 };
      }
      try {
        if (p.full_page && !clip) {
          const m = await cdp.send<{ cssContentSize: { width: number; height: number } }>(tabId, "Page.getLayoutMetrics");
          const { width, height } = m.cssContentSize;
          const cap = 16_384;
          clip = { x: 0, y: 0, width: Math.min(width, cap), height: Math.min(height, cap), scale: 1 };
        }
        const r = await cdp.send<{ data: string }>(tabId, "Page.captureScreenshot", {
          format,
          ...(format === "jpeg" ? { quality: p.quality ?? 80 } : {}),
          ...(clip ? { clip, captureBeyondViewport: true } : {}),
          fromSurface: true,
        });
        const size = clip ? { width: Math.round(clip.width), height: Math.round(clip.height) } : await viewportSize(t);
        return { tab_id: tabId, format, ...size, data: r.data, via: "cdp" } satisfies ScreenshotResult;
      } catch (e) {
        if (!cdpUnavailable(e)) throw e;
        // Fallback: tabs API captures only the active tab of the window.
        if (!t.active) await chrome.tabs.update(tabId, { active: true });
        const dataUrl = await chrome.tabs.captureVisibleTab(t.windowId!, { format, ...(format === "jpeg" ? { quality: p.quality ?? 80 } : {}) });
        const size = await viewportSize(t);
        return { tab_id: tabId, format, ...size, data: dataUrl.replace(/^data:[^,]+,/, ""), via: "tabs_api" } satisfies ScreenshotResult;
      }
    },

    // ----------------------------------------------------------------------- input
    async "tool.click"(raw) {
      const p = raw as ClickParams;
      const { tab: t, tabId } = await tab(p);
      const r = await resolveTarget(t, p.target);
      if (r.disabled) fail("unsupported", `${r.description} is disabled`, "target_disabled");
      checkPointerTarget(r);
      let via: "cdp" | "dom" = "cdp";
      if (p.dom) via = "dom";
      else {
        try {
          const mods = (p.modifiers ?? []).reduce((acc, m) => acc | ({ alt: 1, ctrl: 2, meta: 4, shift: 8 }[m] ?? 0), 0);
          await cdpMouse(tabId, r.x, r.y, { button: p.button ?? "left", clickCount: p.click_count ?? 1, modifiers: mods });
        } catch (e) {
          if (!cdpUnavailable(e)) throw e;
          via = "dom";
        }
      }
      if (via === "dom") await page(t, "click_dom", { target: p.target });
      await sleep(50);
      const dialog = cdp.pendingDialog(tabId);
      return { tab_id: tabId, target: p.target, via, navigated_to: await navigatedTo(t), ...(dialog ? { dialog } : {}) } satisfies ActionResult;
    },
    async "tool.hover"(raw) {
      const p = raw as ClickParams;
      const { tab: t, tabId } = await tab(p);
      const r = await resolveTarget(t, p.target);
      checkPointerTarget(r);
      try {
        await cdp.send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y });
        return { tab_id: tabId, target: p.target, via: "cdp" } satisfies ActionResult;
      } catch (e) {
        if (!cdpUnavailable(e)) throw e;
        fail("unsupported", "hover requires the debugger (CDP) and it is unavailable for this tab", "cdp_unavailable");
      }
    },
    async "tool.fill"(raw) {
      const p = raw as FillParams;
      const { s, tab: t, tabId } = await tab(p);
      const interrupts = s.interruptCount;
      const prep = await page(t, "prepare_fill", { target: p.target });
      if (!prep.found) fail("not_found", `target ${p.target} not found`, "ref_not_found");
      if (!prep.fillable) fail("unsupported", `${prep.description ?? p.target} is not fillable (${prep.reason ?? "not an input"})`, "target_not_fillable");
      let via: "cdp" | "dom" = "cdp";
      if (prep.native_date) via = "dom"; // date/color/range inputs don't accept insertText
      else {
        try {
          await cdp.send(tabId, "Input.insertText", { text: p.value });
          if (p.value === "") {
            // insertText("") is a no-op; clear via select-all + delete.
            await pressKey(tabId, "Delete");
          }
          const check = await page(t, "read_value", { target: `@${prep.ref}`, expected: p.value });
          if (p.submit && !check.focused) {
            fail("unsupported", "input was sent but the field lost focus before Enter", "target_focus_lost", "inspect the page before taking another action");
          }
          if (check.found && !check.matches && prep.kind !== "contenteditable") via = "dom";
        } catch (e) {
          if (!cdpUnavailable(e)) throw e;
          via = "dom";
        }
      }
      if (via === "dom") {
        await page(t, "fill_dom", { target: `@${prep.ref}`, value: p.value });
        if (p.submit) {
          const check = await page(t, "read_value", { target: `@${prep.ref}`, expected: p.value });
          if (!check.focused) fail("unsupported", "field lost focus before Enter", "target_focus_lost", "inspect the page before taking another action");
        }
      }
      if (p.submit) {
        if (s.interruptCount !== interrupts) fail("user_aborted", "input interrupted before Enter", "user_interrupt");
        try {
          await pressKey(tabId, "Enter");
        } catch (e) {
          if (!cdpUnavailable(e)) throw e;
          fail("unsupported", "field filled but Enter requires the debugger (CDP)", "cdp_unavailable");
        }
        await sleep(150);
      }
      return { tab_id: tabId, target: p.target, via, navigated_to: await navigatedTo(t) } satisfies ActionResult;
    },
    async "tool.type"(raw) {
      const p = raw as TypeParams;
      const { s, tabId } = await tab(p);
      const interrupts = s.interruptCount;
      await assertNoDialog(tabId);
      try {
        if (p.delay_ms && p.delay_ms > 0) {
          for (const ch of p.text) {
            // The tab can be returned or moved while we wait between characters.
            await tab({ session_id: s.id, tab_id: tabId });
            if (s.interruptCount !== interrupts) fail("user_aborted", "typing interrupted", "user_interrupt");
            await cdp.send(tabId, "Input.insertText", { text: ch });
            await sleep(p.delay_ms);
          }
        } else await cdp.send(tabId, "Input.insertText", { text: p.text });
      } catch (e) {
        if (!cdpUnavailable(e)) throw e;
        fail("unsupported", "type requires the debugger (CDP); use `bctl fill` on a target instead", "cdp_unavailable");
      }
      return { tab_id: tabId, target: "focused", via: "cdp" } satisfies ActionResult;
    },
    async "tool.press"(raw) {
      const p = raw as PressParams;
      const { tab: t, tabId } = await tab(p);
      await assertNoDialog(tabId);
      if (p.target !== undefined) {
        const focus = await page(t, "focus", { target: p.target });
        if (!focus.focused) fail("unsupported", `cannot focus ${p.target}`, "target_not_focusable");
      }
      try {
        await pressKey(tabId, p.key);
      } catch (e) {
        if (e instanceof CdpError && !cdpUnavailable(e)) throw e;
        if (!(e instanceof CdpError)) fail("invalid_params", String((e as Error).message), "bad_key");
        fail("unsupported", "press requires the debugger (CDP) and it is unavailable for this tab", "cdp_unavailable");
      }
      await sleep(50);
      const dialog = cdp.pendingDialog(tabId);
      return { tab_id: tabId, target: p.target ?? "focused", via: "cdp", navigated_to: await navigatedTo(t), ...(dialog ? { dialog } : {}) } satisfies ActionResult;
    },
    async "tool.select"(raw) {
      const p = raw as SelectParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "select_dom", { target: p.target, values: p.values });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "ref_not_found");
      if (!r.is_select) fail("unsupported", `${p.target} is not a <select>; click the control and choose an option instead`, "target_not_select");
      if (r.missing?.length) fail("not_found", `option(s) not found: ${r.missing.join(", ")}`, "option_not_found", "use the option's value attribute or exact visible label");
      return { tab_id: tabId, target: p.target, via: "dom", selected: r.selected } satisfies SelectResult;
    },
    async "tool.check"(raw) {
      const p = raw as CheckParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "check_dom", { target: p.target, checked: p.checked });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "ref_not_found");
      return { tab_id: tabId, target: p.target, via: "dom", checked: r.checked };
    },
    async "tool.scroll"(raw) {
      const p = raw as ScrollParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "scroll", { target: p.target, delta_x: p.delta_x, delta_y: p.delta_y, to: p.to });
      return { tab_id: tabId, scroll_x: r.scroll_x, scroll_y: r.scroll_y, at_bottom: r.at_bottom } satisfies ScrollResult;
    },
    async "tool.scroll_to"(raw) {
      const p = raw as ClickParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "scroll_to", { target: p.target });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "ref_not_found");
      return { tab_id: tabId, target: p.target, via: "dom" } satisfies ActionResult;
    },

    // ----------------------------------------------------------------------- script / debugging
    async "tool.evaluate"(raw) {
      const p = raw as EvaluateParams;
      const { tab: t, tabId } = await tab(p);
      assertScriptable(t);
      await assertNoDialog(tabId);
      try {
        const r = await cdp.send<{ result: { type: string; value?: unknown; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(tabId, "Runtime.evaluate", {
          expression: p.expression,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
          timeout: p.timeout_ms ?? 15_000,
        });
        if (r.exceptionDetails) fail("internal", r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation threw", "evaluate_threw");
        return { tab_id: tabId, value: r.result.value ?? r.result.description ?? null, type: r.result.type } satisfies EvaluateResult;
      } catch (e) {
        if (!cdpUnavailable(e)) throw e;
        // Fallback: MAIN-world executeScript with Function constructor (blocked by strict page CSP).
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: p.world === "isolated" ? "ISOLATED" : "MAIN",
          func: (src: string) => {
            try {
              // eslint-disable-next-line no-new-func
              const v = new Function(`return (${src})`)();
              return { ok: true, value: v, type: typeof v };
            } catch (err) {
              return { ok: false, error: String((err as Error)?.message ?? err) };
            }
          },
          args: [p.expression],
        });
        const r = results[0]?.result as { ok: boolean; value?: unknown; type?: string; error?: string };
        if (!r?.ok) fail("internal", r?.error ?? "evaluation failed", "evaluate_threw");
        return { tab_id: tabId, value: r.value ?? null, type: r.type ?? "undefined" } satisfies EvaluateResult;
      }
    },
    async "tool.console"(raw) {
      const p = raw as ConsoleParams;
      const { tab: t, tabId } = await tab(p);
      assertScriptable(t);
      let capturing = true;
      try {
        await cdp.attach(tabId);
      } catch {
        capturing = false;
      }
      const c = cdp.capture(tabId);
      let entries = c.console.filter((e) => (p.since_seq ? e.seq > p.since_seq : true) && (p.level ? e.level.includes(p.level) : true));
      if (p.limit) entries = entries.slice(-p.limit);
      if (p.clear) c.console.length = 0;
      return { tab_id: tabId, entries, capturing } satisfies ConsoleResult;
    },
    async "tool.network"(raw) {
      const p = raw as NetworkParams;
      const { tab: t, tabId } = await tab(p);
      assertScriptable(t);
      let capturing = true;
      try {
        await cdp.attach(tabId);
      } catch {
        capturing = false;
      }
      const c = cdp.capture(tabId);
      let body: NetworkResult["body"];
      if (p.body_for) {
        try {
          const r = await cdp.send<{ body: string; base64Encoded: boolean }>(tabId, "Network.getResponseBody", { requestId: p.body_for });
          const max = 512 * 1024;
          body = { request_id: p.body_for, base64: r.base64Encoded, body: r.body.slice(0, max), truncated: r.body.length > max };
        } catch (e) {
          fail("not_found", `response body unavailable for ${p.body_for}: ${(e as Error).message}`, "body_unavailable", "bodies are only retained for requests observed while capturing");
        }
      }
      let entries = c.network.filter((e) => (p.since_seq ? e.seq > p.since_seq : true) && (p.filter ? e.url.includes(p.filter) || e.method === p.filter : true));
      if (p.limit) entries = entries.slice(-p.limit);
      if (p.clear) c.network.length = 0;
      return { tab_id: tabId, entries, capturing, ...(body ? { body } : {}) } satisfies NetworkResult;
    },

    // ----------------------------------------------------------------------- waits
    async "tool.wait_for_element"(raw) {
      const p = raw as WaitForElementParams;
      validateWait("tool.wait_for_element", p);
      const { tabId } = await tab(p);
      return waitForElement(tabId, p, async () => {
        const { tab: current } = await tab({ session_id: p.session_id, tab_id: tabId });
        return page(current, "wait_state", { target: p.target });
      });
    },
    async "tool.wait_for_navigation"(raw) {
      const p = raw as WaitForNavigationParams;
      validateWait("tool.wait_for_navigation", p);
      const { s, tab: t, tabId } = await tab(p);
      const waitUntil = p.wait_until ?? "load";
      const result = await waitForNavigation(t, {
        timeoutMs: p.timeout_ms ?? 15_000, waitUntil, urlIncludes: p.url_includes,
        checkTab: (current) => checkNavigationTab(s, current),
      });
      if (!result) fail("not_found", `tab ${tabId} closed`, "tab_closed");
      return { tab_id: tabId, url: result.tab.url ?? "", reached: result.status === "timeout" ? "timeout" : waitUntil } satisfies WaitForNavigationResult;
    },

    // ----------------------------------------------------------------------- dialogs
    async "tool.dialog_status"(raw) {
      const p = raw as TabScoped;
      const { tabId } = await tab(p);
      const d = cdp.pendingDialog(tabId);
      return { tab_id: tabId, ...(d ? { dialog: d } : {}) } satisfies DialogStatusResult;
    },
    async "tool.dialog_handle"(raw) {
      const p = raw as DialogHandleParams;
      const { tabId } = await tab(p);
      const d = cdp.pendingDialog(tabId);
      if (!d) return { tab_id: tabId, handled: false } satisfies DialogHandleResult;
      await cdp.send(tabId, "Page.handleJavaScriptDialog", { accept: p.accept, ...(p.text !== undefined ? { promptText: p.text } : {}) });
      return { tab_id: tabId, handled: true } satisfies DialogHandleResult;
    },

    // ----------------------------------------------------------------------- misc
    async "tool.cookies"(raw) {
      const p = raw as CookiesParams;
      const { tab: t, tabId } = await tab(p);
      const url = t.url ?? "";
      const cookies = await chrome.cookies.getAll(p.domain ? { domain: p.domain } : { url });
      // Values are intentionally never returned: agents get presence/metadata only.
      return { tab_id: tabId, cookies: cookies.map((c) => ({ name: c.name, domain: c.domain, path: c.path, secure: c.secure, http_only: c.httpOnly, expires: c.expirationDate })) } satisfies CookiesResult;
    },
    async "tool.pdf"(raw) {
      const p = raw as PdfParams;
      const { tabId } = await tab(p);
      try {
        const r = await cdp.send<{ data: string }>(tabId, "Page.printToPDF", { landscape: p.landscape ?? false, printBackground: true });
        return { tab_id: tabId, data: r.data } satisfies PdfResult;
      } catch (e) {
        if (cdpUnavailable(e)) fail("unsupported", "pdf export requires the debugger (CDP)", "cdp_unavailable");
        throw e;
      }
    },

    // ----------------------------------------------------------------------- files
    async "tool.upload"(raw) {
      const p = raw as UploadParams;
      const { tab: t, tabId } = await tab(p);
      if (!Array.isArray(p.files) || p.files.length === 0) fail("invalid_params", "upload needs at least one file", "no_files");
      for (const f of p.files) if (!f || typeof f.name !== "string" || typeof f.data !== "string") fail("invalid_params", "each file needs a name and base64 data", "bad_file");
      const fi = await page(t, "file_input", { target: p.target });
      if (!fi.found) fail("not_found", `target ${p.target} not found in tab ${tabId}`, /^@?e\d+$/.test(p.target.trim()) ? "ref_not_found" : "selector_not_found", "run `bctl snapshot`; file inputs show as `filebutton`, or target the button that opens the file picker");
      if (fi.kind === "input") {
        if (fi.disabled) fail("unsupported", `${fi.description} is disabled`, "target_disabled");
        const r = await page(t, "set_files", { target: `@${fi.ref}`, files: p.files });
        if (!r.ok) {
          if (r.reason === "not_multiple") fail("invalid_params", `${fi.description} accepts one file; got ${p.files.length}`, "input_not_multiple");
          fail("unsupported", `could not set files on ${fi.description}`, "set_files_failed");
        }
        return { tab_id: tabId, target: p.target, via: "input", files: r.names, multiple: !!r.multiple } satisfies UploadResult;
      }
      // Not a file input: click it and answer the file picker it opens. Two signals, whichever
      // comes first: CDP's intercepted file chooser, or the page calling input.click()/showPicker()
      // on a file input (caught in the page, so it works even when Chrome would not show a picker,
      // e.g. for a window that is not on screen).
      const r = await resolveTarget(t, p.target);
      if (r.disabled) fail("unsupported", `${r.description} is disabled`, "target_disabled");
      checkPointerTarget(r);
      const nonce = Math.random().toString(36).slice(2, 10);
      await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: armFileChooserHook, args: [nonce] });
      let intercepting = false;
      if (!FORCE_FALLBACKS) {
        try {
          await cdp.send(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
          intercepting = true;
        } catch (e) {
          if (!cdpUnavailable(e)) throw e;
        }
      }
      const waiter = intercepting ? cdp.waitForEvent(tabId, "Page.fileChooserOpened", 5_000) : null;
      let chooserEvent: Record<string, unknown> | null = null;
      void waiter?.promise.then((ev) => {
        chooserEvent = ev;
      });
      try {
        if (intercepting) {
          const dialogOpened = await cdpMouse(tabId, r.x, r.y, {});
          if (dialogOpened) fail("dialog_pending", "a JavaScript dialog opened instead of a file chooser", "dialog_pending", "decide it with `bctl dialog accept|dismiss`");
        } else await page(t, "click_dom", { target: p.target });
        const marked = `[data-bctl-chooser="${nonce}"]`;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (chooserEvent) break;
          const hit = await chrome.scripting
            .executeScript({ target: { tabId }, world: "ISOLATED", func: (sel: string) => !!document.querySelector(sel), args: [marked] })
            .then((res) => !!res[0]?.result)
            .catch(() => false);
          if (hit) {
            const set = await page(t, "set_files", { target: marked, files: p.files });
            if (!set.ok) {
              if (set.reason === "not_multiple") fail("invalid_params", `the file picker accepts one file; got ${p.files.length}`, "input_not_multiple");
              fail("unsupported", "could not set files on the file input", "set_files_failed");
            }
            return { tab_id: tabId, target: p.target, via: "chooser", files: set.names, multiple: !!set.multiple } satisfies UploadResult;
          }
          await sleep(100);
        }
        const ev = chooserEvent as Record<string, unknown> | null;
        if (!ev) fail("not_found", `clicking ${r.description} did not open a file chooser`, "no_file_chooser", "target the <input type=file> or the control that opens the file picker");
        const mode = String(ev.mode ?? "selectSingle");
        if (p.files.length > 1 && mode !== "selectMultiple") fail("invalid_params", `the file chooser accepts one file; got ${p.files.length}`, "input_not_multiple");
        const backendNodeId = Number(ev.backendNodeId);
        if (!backendNodeId) fail("unsupported", "the file chooser did not report its input element", "no_chooser_input");
        const node = await cdp.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", { backendNodeId });
        if (!node.object.objectId) fail("internal", "could not resolve the file input", "resolve_failed");
        const res = await cdp.send<{ result: { value?: { names?: string[] } }; exceptionDetails?: { text?: string } }>(tabId, "Runtime.callFunctionOn", {
          objectId: node.object.objectId,
          functionDeclaration: SET_FILES_FN,
          arguments: [{ value: p.files }],
          returnByValue: true,
        });
        if (res.exceptionDetails) fail("internal", `setting files failed: ${res.exceptionDetails.text ?? "exception"}`, "set_files_failed");
        return { tab_id: tabId, target: p.target, via: "chooser", files: res.result.value?.names ?? [], multiple: mode === "selectMultiple" } satisfies UploadResult;
      } finally {
        waiter?.cancel();
        if (intercepting) await cdp.send(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
        await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: disarmFileChooserHook, args: [nonce] }).catch(() => undefined);
      }
    },
    async "tool.download"(raw) {
      const p = raw as DownloadParams;
      const { s, tab: t, tabId } = await tab(p);
      if (!chrome.downloads) fail("unsupported", "this extension build has no downloads permission; update the extension to 1.1 or newer", "downloads_unavailable");
      let url = p.url?.trim();
      if (!url && p.target) {
        const r = await page(t, "link_url", { target: p.target });
        if (!r.found) fail("not_found", `target ${p.target} not found`, "ref_not_found", "run `bctl snapshot` again");
        if (!r.url) fail("unsupported", `${r.description} is not a link`, "target_not_link", "click it instead, then run `bctl downloads wait`");
        url = r.url as string;
      }
      if (!url) fail("invalid_params", "download needs a url or a link target", "no_url");
      try {
        url = new URL(url, t.url && /^https?:/.test(t.url) ? t.url : undefined).href;
      } catch {
        fail("invalid_params", `not a valid URL: ${url}`, "bad_url");
      }
      if (!/^(https?|data|blob):/i.test(url)) fail("invalid_params", `only http(s), data and blob URLs can be downloaded: ${url}`, "bad_url");
      let id: number;
      try {
        id = await chrome.downloads.download({ url, saveAs: false, conflictAction: "uniquify", ...(p.filename ? { filename: p.filename } : {}) });
      } catch (e) {
        fail("permission_denied", `download refused: ${(e as Error).message}`, "download_refused");
      }
      downloads.claim(id, s.id);
      const info = await downloads.info(id);
      if (!info) fail("internal", `download ${id} vanished`, "download_missing");
      return { tab_id: tabId, download: info } satisfies DownloadResult;
    },
    async "tool.downloads"(raw) {
      const p = raw as DownloadsParams;
      const s = session(p);
      if (!chrome.downloads) fail("unsupported", "this extension build has no downloads permission; update the extension to 1.1 or newer", "downloads_unavailable");
      if (p.download_id !== undefined && downloads.ownerOf(p.download_id) !== s.id) fail("not_found", `download ${p.download_id} does not belong to session ${s.id}`, "download_not_in_session", "run `bctl downloads` to list this session's downloads");
      let waited;
      let timedOut;
      if (p.wait) {
        const r = await downloads.wait(s.id, { downloadId: p.download_id, sinceMs: p.since_ms, timeoutMs: Math.min(p.timeout_ms ?? 60_000, 600_000) });
        waited = r.waited;
        timedOut = r.timedOut;
      } else if (p.download_id !== undefined) waited = await downloads.info(p.download_id);
      const list = await downloads.list(s.id);
      return { downloads: list, ...(waited ? { waited } : {}), ...(timedOut ? { timed_out: true } : {}) } satisfies DownloadsResult;
    },

    // ----------------------------------------------------------------------- tables
    async "tool.tables"(raw) {
      const p = raw as TablesParams;
      const { tab: t, tabId } = await tab(p);
      const r = await page(t, "tables", { target: p.target, max_rows: p.max_rows ?? 500 });
      if (!r.found) fail("not_found", `target ${p.target} not found`, "selector_not_found");
      return { tab_id: tabId, url: r.url, tables: r.tables } satisfies TablesResult;
    },

    // ----------------------------------------------------------------------- recording
    async "tool.record_start"(raw) {
      const p = raw as ToolRecordStartParams;
      const { s, tab: t, tabId } = await tab(p);
      assertScriptable(t);
      try {
        await recorder.start(tabId, s.id, p.recording_id, { quality: p.quality, maxWidth: p.max_width, maxHeight: p.max_height });
      } catch (e) {
        if (cdpUnavailable(e)) fail("unsupported", "recording requires the debugger (CDP) and it is unavailable for this tab", "cdp_unavailable");
        if (e instanceof CdpError) throw e;
        fail("invalid_params", String((e as Error).message), "already_recording");
      }
      return { recording_id: p.recording_id, tab_id: tabId };
    },
    async "tool.record_stop"(raw) {
      const p = raw as SessionScoped;
      const s = session(p);
      const r = await recorder.stop(s.id);
      return r ? { recording_id: r.recordingId, tab_id: r.tabId, frames: r.frames } : { recording_id: null, frames: 0 };
    },
  };
  return tools;
}

async function viewportSize(t: chrome.tabs.Tab): Promise<{ width: number; height: number }> {
  return { width: t.width ?? 0, height: t.height ?? 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
