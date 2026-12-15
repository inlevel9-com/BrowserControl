// Session registry: each session owns one Agent Window plus any explicitly borrowed user tabs.
import type { ControllerInfo } from "@browser-control/protocol";

export interface BorrowRecord {
  fromWindowId: number;
  fromIndex: number;
  wasActive: boolean;
}

export interface Session {
  id: string;
  windowId: number;
  activeTabId: number | null;
  borrowed: Map<number, BorrowRecord>;
  interruptCount: number;
  createdAt: number;
  controller?: ControllerInfo;
  incognito: boolean;
}

export class SessionManager {
  readonly sessions = new Map<string, Session>();
  // A session stops accepting commands before its window has finished closing.
  private readonly closingWindows = new Map<number, Session>();
  private readonly pendingBorrows = new Map<number, Promise<chrome.tabs.Tab>>();

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  byWindow(windowId: number): Session | undefined {
    for (const s of this.sessions.values()) if (s.windowId === windowId) return s;
    return undefined;
  }

  private isAgentWindow(windowId: number): boolean {
    return this.closingWindows.has(windowId) || !!this.byWindow(windowId);
  }

  /** Chromium can replace the tab behind a borrowed page during prerendering. */
  replaceTab(addedTabId: number, removedTabId: number): void {
    for (const s of this.sessions.values()) {
      const rec = s.borrowed.get(removedTabId);
      if (rec) {
        s.borrowed.delete(removedTabId);
        s.borrowed.set(addedTabId, rec);
      }
      if (s.activeTabId === removedTabId) s.activeTabId = addedTabId;
    }
  }

  private borrowedElsewhere(tabId: number, s: Session): boolean {
    for (const other of this.sessions.values()) if (other !== s && other.borrowed.has(tabId)) return true;
    for (const other of this.closingWindows.values()) if (other !== s && other.borrowed.has(tabId)) return true;
    return false;
  }

  canControl(s: Session, tab: chrome.tabs.Tab): boolean {
    return this.get(s.id) === s && tab.windowId === s.windowId && tab.id !== undefined && !this.borrowedElsewhere(tab.id, s);
  }

  /** A manually moved borrowed tab must not grant access to another session. */
  async owner(tabId: number): Promise<Session | undefined> {
    try {
      const tab = await chrome.tabs.get(tabId);
      const s = this.byWindow(tab.windowId);
      if (s && !this.borrowedElsewhere(tabId, s)) return s;
    } catch {
      /* gone */
    }
    return undefined;
  }

  async create(opts: { id: string; focused?: boolean; width?: number; height?: number; incognito?: boolean; controller?: ControllerInfo }): Promise<Session> {
    if (this.sessions.has(opts.id)) throw new Error(`session ${opts.id} already exists`);
    if (opts.incognito && !(await chrome.extension.isAllowedIncognitoAccess())) {
      throw new Error("incognito access is not allowed for this extension; enable it in the browser's extension settings");
    }
    const win = await chrome.windows.create({
      url: "about:blank",
      focused: opts.focused ?? false,
      type: "normal",
      incognito: opts.incognito ?? false,
      ...(opts.width ? { width: opts.width } : {}),
      ...(opts.height ? { height: opts.height } : {}),
    });
    if (!win?.id) throw new Error("chrome.windows.create returned no window");
    let tabId = win.tabs?.[0]?.id ?? null;
    if (tabId == null) {
      const tabs = await chrome.tabs.query({ windowId: win.id });
      tabId = tabs[0]?.id ?? null;
    }
    const s: Session = {
      id: opts.id,
      windowId: win.id,
      activeTabId: tabId,
      borrowed: new Map(),
      interruptCount: 0,
      createdAt: Date.now(),
      controller: opts.controller,
      incognito: opts.incognito ?? false,
    };
    this.sessions.set(opts.id, s);
    return s;
  }

  /** Return borrowed tabs. Keep the window open if a user page may still be in it. */
  async destroy(id: string): Promise<{ returned: number[]; closed: number[] }> {
    const s = this.sessions.get(id);
    if (!s) return { returned: [], closed: [] };
    this.sessions.delete(id);
    this.closingWindows.set(s.windowId, s);
    const returned: number[] = [];
    const borrowed = new Set(s.borrowed.keys());
    try {
      for (const tabId of borrowed) {
        try {
          await this.returnTab(s, tabId);
          returned.push(tabId);
        } catch {
          // Other tabs may still be returned. The failed one keeps its borrow record.
        }
      }
      if (s.borrowed.size) return { returned, closed: [] };
      const tabs = await chrome.tabs.query({ windowId: s.windowId });
      const closed = tabs.flatMap((t) => t.id === undefined ? [] : [t.id]);
      if (closed.some((tabId) => borrowed.has(tabId) || this.borrowedElsewhere(tabId, s))) {
        return { returned: returned.filter((tabId) => !closed.includes(tabId)), closed: [] };
      }
      await chrome.windows.remove(s.windowId);
      return { returned, closed };
    } catch {
      return { returned, closed: [] };
    } finally {
      this.closingWindows.delete(s.windowId);
    }
  }

  async borrowTab(s: Session, tabId: number): Promise<BorrowRecord & { tab: chrome.tabs.Tab }> {
    const tab = await chrome.tabs.get(tabId);
    if (this.get(s.id) !== s) throw new Error("session ended before the tab could be borrowed");
    if (tab.windowId === s.windowId) throw new Error("tab is already in the Agent Window");
    if (this.isAgentWindow(tab.windowId)) throw new Error("tab belongs to another session's Agent Window");
    if (s.borrowed.has(tabId) || this.borrowedElsewhere(tabId, s)) throw new Error(`tab ${tabId} is already borrowed`);
    if (!!tab.incognito !== s.incognito) throw new Error("incognito mismatch between tab and session");
    const rec: BorrowRecord = { fromWindowId: tab.windowId, fromIndex: tab.index, wasActive: !!tab.active };
    // Reserve before moving so a concurrent stop cannot close an untracked user tab.
    s.borrowed.set(tabId, rec);
    try {
      const move = chrome.tabs.move(tabId, { windowId: s.windowId, index: -1 });
      this.pendingBorrows.set(tabId, move);
      await move;
    } catch (e) {
      s.borrowed.delete(tabId);
      throw e;
    } finally {
      this.pendingBorrows.delete(tabId);
    }
    // Activation can fail independently after a successful move.
    if (this.get(s.id) === s) await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    if (this.get(s.id) !== s) throw new Error("session ended while borrowing the tab");
    s.activeTabId = tabId;
    return { ...rec, tab };
  }

  async returnTab(s: Session, tabId: number): Promise<number> {
    const rec = s.borrowed.get(tabId);
    if (!rec) throw new Error(`tab ${tabId} is not borrowed by session ${s.id}`);
    // A stop or disconnect can race an in-flight borrow.
    const pending = this.pendingBorrows.get(tabId);
    if (pending) await pending;
    let targetWindow: number | undefined = rec.fromWindowId;
    try {
      await chrome.windows.get(targetWindow);
    } catch {
      const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
      targetWindow = wins.find((w) => w.id !== undefined && !this.isAgentWindow(w.id) && w.incognito === s.incognito)?.id;
    }
    if (targetWindow === undefined) {
      const created = await chrome.windows.create({ tabId, focused: false, incognito: s.incognito });
      targetWindow = created?.id;
    } else {
      await chrome.tabs.move(tabId, { windowId: targetWindow, index: rec.fromIndex });
    }
    if (targetWindow === undefined || (await chrome.tabs.get(tabId)).windowId !== targetWindow) {
      throw new Error(`could not return tab ${tabId} to a user window`);
    }
    s.borrowed.delete(tabId);
    if (s.activeTabId === tabId) s.activeTabId = null;
    if (rec.wasActive) await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return targetWindow;
  }

  async controlledTabs(s: Session): Promise<chrome.tabs.Tab[]> {
    const inWindow = await chrome.tabs.query({ windowId: s.windowId }).catch(() => [] as chrome.tabs.Tab[]);
    return inWindow.filter((tab) => this.canControl(s, tab));
  }

  /** Resolve the tab a tool should act on. */
  async resolveTab(s: Session, tabId?: number): Promise<chrome.tabs.Tab> {
    if (tabId !== undefined) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new TabError("not_found", `tab ${tabId} not found`, "tab_not_found");
      if (!this.canControl(s, tab)) {
        throw new TabError("permission_denied", `tab ${tabId} is not controlled by session ${s.id}; borrow it first`, "tab_not_controlled");
      }
      return tab;
    }
    if (s.activeTabId != null) {
      const tab = await chrome.tabs.get(s.activeTabId).catch(() => null);
      if (tab && this.canControl(s, tab)) return tab;
    }
    const tabs = await chrome.tabs.query({ windowId: s.windowId, active: true }).catch(() => [] as chrome.tabs.Tab[]);
    const tab = tabs[0];
    if (!tab?.id) throw new TabError("not_found", `session ${s.id} has no active tab`, "no_active_tab");
    if (!this.canControl(s, tab)) throw new TabError("permission_denied", "tab is no longer controlled by this session", "tab_not_controlled");
    s.activeTabId = tab.id;
    return tab;
  }
}

export class TabError extends Error {
  readonly code: "not_found" | "permission_denied" | "unsupported";
  readonly reason: string;

  constructor(code: TabError["code"], message: string, reason: string) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^(chrome|edge|whale|brave|arc|dia|about|devtools|view-source|chrome-extension|chrome-untrusted):/i.test(url) && url !== "about:blank";
}
