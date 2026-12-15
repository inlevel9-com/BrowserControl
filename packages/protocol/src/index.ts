// BrowserControl wire protocol — shared by the bctl CLI/daemon and the extension.
//
// Three frame shapes travel on both links (CLI↔daemon JSON lines, daemon↔extension WebSocket):
//   request  { id, method, params? }
//   response { id, result } | { id, error: { code, message, data? } }
//   event    { event, payload? }
// The transport never interprets frames; routing happens in the daemon and the extension dispatcher.

export const PROTOCOL_VERSION = "1.2";
export const DEFAULT_REMOTE_PORT = 52811;
export const DEFAULT_WS_PORT = 52810;
export const EXTENSION_CLIENT_ID = "browser-control-extension";
export const DAEMON_SERVER_ID = "bctl-daemon";

export type RpcId = string;

export type ErrorCode =
  | "unknown_method"
  | "unsupported"
  | "invalid_params"
  | "not_found"
  | "permission_denied"
  | "timeout"
  | "dialog_pending"
  | "cdp_failed"
  | "protocol_error"
  | "cancelled"
  | "user_aborted"
  | "version_mismatch"
  | "multiple_browsers_online"
  | "no_browser_connected"
  | "browser_disconnected"
  | "internal";

export interface RpcErrorData {
  /** Stable machine reason for hint selection (e.g. `ref_not_found`, `tab_not_controlled`). */
  reason?: string;
  /** Recovery hint for agents. */
  hint?: string;
  [key: string]: unknown;
}

export interface RpcError {
  code: ErrorCode;
  message: string;
  data?: RpcErrorData;
}

export interface RequestFrame<P = unknown> {
  id: RpcId;
  method: string;
  params?: P;
}
export interface OkResponseFrame<R = unknown> {
  id: RpcId;
  result: R;
}
export interface ErrResponseFrame {
  id: RpcId;
  error: RpcError;
}
export type ResponseFrame<R = unknown> = OkResponseFrame<R> | ErrResponseFrame;
export interface EventFrame<P = unknown> {
  event: string;
  payload?: P;
}
export type Frame = RequestFrame | ResponseFrame | EventFrame;

export function isRequestFrame(f: unknown): f is RequestFrame {
  return !!f && typeof f === "object" && typeof (f as RequestFrame).method === "string" && typeof (f as RequestFrame).id === "string";
}
export function isResponseFrame(f: unknown): f is ResponseFrame {
  return (
    !!f &&
    typeof f === "object" &&
    typeof (f as ResponseFrame).id === "string" &&
    !("method" in (f as object)) &&
    ("result" in (f as object) || "error" in (f as object))
  );
}
export function isEventFrame(f: unknown): f is EventFrame {
  return !!f && typeof f === "object" && typeof (f as EventFrame).event === "string" && !("id" in (f as object));
}
export function isErrResponse(f: ResponseFrame): f is ErrResponseFrame {
  return "error" in f;
}

export function rpcError(code: ErrorCode, message: string, data?: RpcErrorData): RpcError {
  return data ? { code, message, data } : { code, message };
}

export class RpcFailure extends Error {
  readonly error: RpcError;
  constructor(error: RpcError) {
    super(`${error.code}: ${error.message}`);
    this.name = "RpcFailure";
    this.error = error;
  }
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/** Methods served by the daemon itself (CLI → daemon). */
export const DAEMON_METHODS = [
  "system.ping",
  "system.status",
  "system.shutdown",
  "browser.list",
  "session.start",
  "session.stop",
  "session.stop_all",
  "session.list",
  "session.resume",
  "tool.wait_ms",
  "record.start",
  "record.stop",
  "download.fetch",
  "artifact.read",
  "artifact.list",
  "remote.status",
  "remote.reload",
] as const;

/** Methods the daemon forwards to the owning extension (CLI → daemon → extension). */
export const TOOL_METHODS = [
  "tool.session_start",
  "tool.session_stop",
  "tool.tab_list",
  "tool.tab_create",
  "tool.tab_close",
  "tool.tab_select",
  "tool.tab_borrow",
  "tool.tab_return",
  "tool.window_resize",
  "tool.navigate",
  "tool.navigate_back",
  "tool.navigate_forward",
  "tool.reload",
  "tool.snapshot",
  "tool.get_html",
  "tool.get_text",
  "tool.find",
  "tool.screenshot",
  "tool.click",
  "tool.hover",
  "tool.fill",
  "tool.type",
  "tool.press",
  "tool.select",
  "tool.check",
  "tool.scroll",
  "tool.scroll_to",
  "tool.evaluate",
  "tool.console",
  "tool.network",
  "tool.wait_for_element",
  "tool.wait_for_navigation",
  "tool.dialog_status",
  "tool.dialog_handle",
  "tool.cookies",
  "tool.pdf",
  "tool.upload",
  "tool.tables",
  "tool.record_start",
  "tool.record_stop",
  "tool.download",
  "tool.downloads",
] as const;

export type DaemonMethod = (typeof DAEMON_METHODS)[number];
export type ToolMethod = (typeof TOOL_METHODS)[number];
export type Method = DaemonMethod | ToolMethod | "system.handshake" | "cancel";

export function isToolMethod(m: string): m is ToolMethod {
  return (TOOL_METHODS as readonly string[]).includes(m);
}

/** Effect class, used by the daemon to gate actions after a user pressed Stop in the Agent Window. */
export type MethodEffect = "read" | "mutate" | "control";

const READ_METHODS: ReadonlySet<string> = new Set([
  "tool.tab_list",
  "tool.snapshot",
  "tool.get_html",
  "tool.get_text",
  "tool.find",
  "tool.screenshot",
  "tool.console",
  "tool.network",
  "tool.wait_for_element",
  "tool.wait_for_navigation",
  "tool.dialog_status",
  "tool.cookies",
  "tool.pdf",
  "tool.tables",
  "tool.downloads",
  "tool.record_start",
  "tool.record_stop",
]);

export function methodEffect(method: string): MethodEffect {
  if (!method.startsWith("tool.")) return "control";
  if (method === "tool.session_start" || method === "tool.session_stop" || method === "tool.wait_ms") return "control";
  return READ_METHODS.has(method) ? "read" : "mutate";
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type EventKind =
  | "system.heartbeat"
  | "browser.connected"
  | "browser.disconnected"
  | "session.window_closed"
  | "session.user_interrupt"
  | "session.activity"
  | "dialog.changed"
  | "record.frame"
  | "record.ended";

// ---------------------------------------------------------------------------
// Handshake (extension → daemon, first frame on the WebSocket)
// ---------------------------------------------------------------------------

export interface BrowserMeta {
  /** Detected vendor id: chrome | edge | whale | brave | arc | dia | opera | vivaldi | yandex | chromium */
  name: string;
  /** Chromium/vendor version string. */
  version: string;
  /** Chromium major version, when known. */
  chromium?: string;
  /** How `name` was decided: ua | brands | api | process | label */
  detected_by?: string;
}

export interface HandshakeParams {
  client: string;
  version: string;
  protocol_version: string;
  /** Random id persisted in extension storage; stable per browser profile. */
  instance_id: string;
  browser: BrowserMeta;
  /** User-chosen label from the popup (e.g. "work-chrome"). */
  label: string;
}

export interface HandshakeResult {
  server: string;
  version: string;
  protocol_version: string;
  /** Daemon-side process identity of the peer (macOS/Linux: from lsof), when resolved. */
  process?: ProcessIdentity;
}

export interface ProcessIdentity {
  pid: number;
  /** Executable/app name, e.g. "Google Chrome", "Arc", "Dia", "Whale", "Brave Browser", "Microsoft Edge". */
  name: string;
  /** Normalised vendor id derived from `name`. */
  browser?: string;
  path?: string;
}

// ---------------------------------------------------------------------------
// Daemon status / browsers / sessions
// ---------------------------------------------------------------------------

export interface BrowserEntry {
  instance_id: string;
  label: string;
  browser: BrowserMeta;
  extension_version: string;
  protocol_version: string;
  process?: ProcessIdentity;
  connected_at: string;
  sessions: number;
}

export interface SessionEntry {
  session_id: string;
  browser_instance_id: string;
  browser_name: string;
  created_at: string;
  last_activity_at: string;
  agent_window_id?: number;
  active_tab_id?: number;
  interrupted?: boolean;
  controller?: ControllerInfo;
}

export interface StatusResult {
  daemon_version: string;
  protocol_version: string;
  pid: number;
  uptime_secs: number;
  ws_port: number;
  sock_path: string;
  home: string;
  browsers: BrowserEntry[];
  sessions: SessionEntry[];
}

export interface BrowserListResult {
  browsers: BrowserEntry[];
}

export interface ControllerInfo {
  name: string;
  project?: string;
}

export interface SessionStartParams {
  /** Select a browser by instance id or unique label; required when >1 browser is connected. */
  browser?: string;
  focused?: boolean;
  width?: number;
  height?: number;
  incognito?: boolean;
  controller?: ControllerInfo;
}
export interface SessionStartResult {
  session_id: string;
  browser_instance_id: string;
  browser: BrowserMeta;
  agent_window_id?: number;
  active_tab_id?: number;
}
export interface SessionStopParams {
  session_id: string;
}
export interface SessionStopResult extends ToolSessionStopResult {
  session_id: string;
}
export interface SessionListResult {
  sessions: SessionEntry[];
}

export interface WaitMsParams {
  ms: number;
}
export interface WaitMsResult {
  waited_ms: number;
}

// ---------------------------------------------------------------------------
// Tool params/results (daemon → extension). Every tool carries `session_id`.
// ---------------------------------------------------------------------------

export interface SessionScoped {
  session_id: string;
}
export interface TabScoped extends SessionScoped {
  /** Target tab; defaults to the session's active tab. */
  tab_id?: number;
}

export interface ToolSessionStartParams extends SessionScoped {
  focused?: boolean;
  width?: number;
  height?: number;
  incognito?: boolean;
  controller?: ControllerInfo;
}
export interface ToolSessionStartResult {
  agent_window_id: number;
  active_tab_id: number;
}
export interface ToolSessionStopResult {
  returned_tabs: number[];
  closed_tabs: number[];
  /** Return could not be confirmed. The extension did not close the window. */
  unreturned_tabs?: number[];
}

export type TabScope = "user" | "agent" | "all";
export interface TabInfo {
  tab_id: number;
  window_id: number;
  title?: string;
  url?: string;
  active?: boolean;
  scope: "user" | "agent";
  borrowed?: boolean;
}
export interface TabListParams extends SessionScoped {
  scope?: TabScope;
}
export interface TabListResult {
  tabs: TabInfo[];
  active_tab_id?: number;
}
export interface TabCreateParams extends SessionScoped {
  url?: string;
  active?: boolean;
}
export interface TabCreateResult {
  tab_id: number;
}
export interface TabIdParams extends SessionScoped {
  tab_id: number;
}
export interface TabBorrowResult {
  tab_id: number;
  from_window_id: number;
  title?: string;
  url?: string;
}
export interface TabReturnResult {
  tab_id: number;
  window_id: number;
}
export interface WindowResizeParams extends SessionScoped {
  width: number;
  height: number;
}

export interface NavigateParams extends TabScoped {
  url: string;
  /** Wait condition after navigation. Default `load`. */
  wait_until?: "none" | "load" | "domcontentloaded";
  timeout_ms?: number;
}
export interface NavigateResult {
  tab_id: number;
  url: string;
  title?: string;
  status: "complete" | "timeout";
}
export type HistoryParams = TabScoped & { timeout_ms?: number };

export interface SnapshotParams extends TabScoped {
  /** `interactive` (default): clickable/typable + headings/landmarks. `full`: every visible text node. */
  mode?: "interactive" | "full";
  max_chars?: number;
  /** Restrict to the subtree of a ref or CSS selector. */
  root?: string;
  /** Request a compact reply relative to the most recent observation. */
  since?: string;
}
export type SnapshotDelta =
  | { kind: "unchanged"; base_id: string }
  | { kind: "patch"; base_id: string; start_line: number; delete_count: number };
export interface SnapshotResult {
  tab_id: number;
  url: string;
  title: string;
  /** Observation id; refs are valid for this document until navigation. */
  observation_id: string;
  /** Full outline unless delta is present. For a patch, the replacement lines. */
  text: string;
  delta?: SnapshotDelta;
  ref_count: number;
  truncated: boolean;
  dialog?: DialogInfo;
}

export interface GetHtmlParams extends TabScoped {
  /** Ref or CSS selector; defaults to the document element. */
  target?: string;
  outer?: boolean;
  max_chars?: number;
}
export interface GetHtmlResult {
  tab_id: number;
  html: string;
  truncated: boolean;
}
export interface GetTextParams extends TabScoped {
  target?: string;
  max_chars?: number;
}
export interface GetTextResult {
  tab_id: number;
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}
export interface FindParams extends TabScoped {
  /** Case-insensitive substring over role/name/text. */
  query: string;
  limit?: number;
}
export interface FindResult {
  tab_id: number;
  observation_id: string;
  matches: Array<{ ref: string; role: string; name: string; text?: string }>;
}

export interface ScreenshotParams extends TabScoped {
  /** Ref or CSS selector to clip to. */
  target?: string;
  full_page?: boolean;
  format?: "png" | "jpeg";
  quality?: number;
}
export interface ScreenshotResult {
  tab_id: number;
  format: "png" | "jpeg";
  width: number;
  height: number;
  /** Base64 image bytes. */
  data: string;
  /** How the capture was taken: cdp | tabs_api */
  via: string;
}

export type MouseButton = "left" | "right" | "middle";
export type KeyModifier = "alt" | "ctrl" | "meta" | "shift";

export interface TargetParams extends TabScoped {
  /** `@e12` ref from snapshot, or a CSS selector. */
  target: string;
}
export interface ClickParams extends TargetParams {
  button?: MouseButton;
  click_count?: number;
  modifiers?: KeyModifier[];
  /** Skip the trusted CDP path and dispatch DOM events only. */
  dom?: boolean;
}
export interface ActionResult {
  tab_id: number;
  target: string;
  /** `cdp` (trusted input) or `dom` (synthetic events). */
  via: "cdp" | "dom";
  /** URL after the action, when it changed. */
  navigated_to?: string;
  dialog?: DialogInfo;
}
export interface FillParams extends TargetParams {
  value: string;
  /** Submit with Enter after filling. */
  submit?: boolean;
}
export interface TypeParams extends TabScoped {
  text: string;
  delay_ms?: number;
}
export interface PressParams extends TabScoped {
  /** Key combo such as `Enter`, `Control+a`, `Shift+Tab`, `ArrowDown`. */
  key: string;
  target?: string;
}
export interface SelectParams extends TargetParams {
  values: string[];
}
export interface SelectResult extends ActionResult {
  selected: string[];
}
export interface CheckParams extends TargetParams {
  checked: boolean;
}
export interface ScrollParams extends TabScoped {
  target?: string;
  delta_x?: number;
  delta_y?: number;
  /** Scroll to an absolute position instead. */
  to?: "top" | "bottom";
}
export interface ScrollResult {
  tab_id: number;
  scroll_x: number;
  scroll_y: number;
  at_bottom: boolean;
}

export interface EvaluateParams extends TabScoped {
  expression: string;
  /** Run in the page's MAIN world (default) or the extension's ISOLATED world. */
  world?: "main" | "isolated";
  timeout_ms?: number;
}
export interface EvaluateResult {
  tab_id: number;
  value: unknown;
  type: string;
}

export interface ConsoleEntry {
  seq: number;
  ts: number;
  level: string;
  text: string;
  url?: string;
  line?: number;
}
export interface ConsoleParams extends TabScoped {
  since_seq?: number;
  level?: string;
  limit?: number;
  clear?: boolean;
}
export interface ConsoleResult {
  tab_id: number;
  entries: ConsoleEntry[];
  capturing: boolean;
}
export interface NetworkEntry {
  seq: number;
  ts: number;
  request_id: string;
  method: string;
  url: string;
  status?: number;
  mime?: string;
  resource_type?: string;
  failed?: string;
  duration_ms?: number;
}
export interface NetworkParams extends TabScoped {
  since_seq?: number;
  filter?: string;
  limit?: number;
  clear?: boolean;
  /** Fetch the response body for one request id. */
  body_for?: string;
}
export interface NetworkResult {
  tab_id: number;
  entries: NetworkEntry[];
  capturing: boolean;
  body?: { request_id: string; base64: boolean; body: string; truncated: boolean };
}

export interface WaitForElementParams extends TabScoped {
  target: string;
  state?: "visible" | "hidden" | "attached" | "detached";
  timeout_ms?: number;
  poll_ms?: number;
}
export interface WaitForElementResult {
  tab_id: number;
  matched: boolean;
  elapsed_ms: number;
  /** Last probe completed within the budget, or null if no probe completed. */
  attached: boolean | null;
  visible: boolean | null;
}
export interface WaitForNavigationParams extends TabScoped {
  /** Wait until the URL contains this literal substring (optional). */
  url_includes?: string;
  wait_until?: "load" | "domcontentloaded";
  timeout_ms?: number;
}
export interface WaitForNavigationResult {
  tab_id: number;
  url: string;
  reached: "load" | "domcontentloaded" | "timeout";
}

/** Validate before dispatch so a malformed timeout cannot start a navigation. */
export function waitOptionsError(method: string, params: Record<string, unknown>): RpcError | undefined {
  const { timeout_ms, poll_ms, state, wait_until } = params;
  if (timeout_ms !== undefined && (typeof timeout_ms !== "number" || !Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 300_000)) {
    return rpcError("invalid_params", "timeout_ms must be an integer from 1 to 300000", { reason: "invalid_timeout" });
  }
  if (method === "tool.wait_for_element") {
    if (typeof params.target !== "string" || !params.target.trim()) return rpcError("invalid_params", "expected an element ref or CSS selector", { reason: "invalid_target" });
    if (poll_ms !== undefined && (typeof poll_ms !== "number" || !Number.isInteger(poll_ms) || poll_ms < 16 || poll_ms > 2000)) {
      return rpcError("invalid_params", "poll_ms must be an integer from 16 to 2000", { reason: "invalid_poll" });
    }
    if (state !== undefined && !["visible", "hidden", "attached", "detached"].includes(state as string)) {
      return rpcError("invalid_params", "expected visible, hidden, attached or detached", { reason: "invalid_state" });
    }
  } else if (method === "tool.wait_for_navigation" && params.url_includes !== undefined && typeof params.url_includes !== "string") {
    return rpcError("invalid_params", "url_includes must be a string", { reason: "invalid_url_filter" });
  } else if (wait_until !== undefined && wait_until !== "load" && wait_until !== "domcontentloaded" && !(method === "tool.navigate" && wait_until === "none")) {
    return rpcError("invalid_params", "invalid navigation wait condition", { reason: "invalid_wait_until" });
  }
}

export type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";
export interface DialogInfo {
  tab_id: number;
  type: DialogType;
  message: string;
  default_prompt?: string;
  url?: string;
  opened_at: number;
}
export interface DialogStatusResult {
  tab_id: number;
  dialog?: DialogInfo;
}
export interface DialogHandleParams extends TabScoped {
  accept: boolean;
  text?: string;
}
export interface DialogHandleResult {
  tab_id: number;
  handled: boolean;
}

export interface CookiesParams extends TabScoped {
  /** Only metadata is ever returned; values are redacted. */
  domain?: string;
}
export interface CookiesResult {
  tab_id: number;
  cookies: Array<{ name: string; domain: string; path: string; secure: boolean; http_only: boolean; expires?: number }>;
}
export interface PdfParams extends TabScoped {
  landscape?: boolean;
}
export interface PdfResult {
  tab_id: number;
  data: string;
}

// ---------------------------------------------------------------------------
// Files: upload, downloads, artifacts
// ---------------------------------------------------------------------------

/** A file carried over the wire (the CLI reads it on its own machine). */
export interface WireFile {
  name: string;
  mime?: string;
  /** Base64 bytes. */
  data: string;
}
export interface UploadParams extends TargetParams {
  files: WireFile[];
}
export interface UploadResult {
  tab_id: number;
  target: string;
  /** `input`: set on the resolved <input type=file>; `chooser`: the click opened a file chooser that was answered. */
  via: "input" | "chooser";
  files: string[];
  multiple: boolean;
}

export interface DownloadParams extends TabScoped {
  /** Absolute or page-relative URL. Either `url` or `target` (a link ref/selector). */
  url?: string;
  target?: string;
  /** File name to save as (inside the browser's download directory). */
  filename?: string;
}
export interface DownloadInfo {
  download_id: number;
  url: string;
  /** Absolute path on the browser's machine once known. */
  filename: string;
  basename: string;
  mime?: string;
  state: "in_progress" | "complete" | "interrupted";
  error?: string;
  bytes_received: number;
  total_bytes: number;
  started_at: string;
  ended_at?: string;
}
export interface DownloadResult {
  tab_id: number;
  download: DownloadInfo;
}
export interface DownloadsParams extends SessionScoped {
  download_id?: number;
  /** Wait until the download (or the newest/next session download) is no longer in progress. */
  wait?: boolean;
  /** With `wait` and no id: only consider downloads started at/after this epoch ms. */
  since_ms?: number;
  timeout_ms?: number;
}
export interface DownloadsResult {
  downloads: DownloadInfo[];
  /** Set when `wait` was requested: the download that was waited for. */
  waited?: DownloadInfo;
  timed_out?: boolean;
}
export interface DownloadFetchParams extends SessionScoped {
  download_id: number;
}

export interface ArtifactInfo {
  artifact_id: string;
  kind: "recording" | "download";
  name: string;
  size: number;
  mime: string;
  /** Path on the daemon's machine. */
  path: string;
  session_id: string;
  created_at: string;
}
export interface ArtifactReadParams {
  artifact_id: string;
  offset?: number;
  /** Max bytes to return (capped by the daemon at 4 MiB). */
  length?: number;
}
export interface ArtifactReadResult {
  artifact_id: string;
  offset: number;
  data: string;
  size: number;
  eof: boolean;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface TablesParams extends TabScoped {
  /** Ref/selector of a table, or of a container whose tables are wanted. */
  target?: string;
  max_rows?: number;
}
export interface TableData {
  index: number;
  ref: string;
  /** `table` for <table>, otherwise the ARIA role (grid, treegrid, table). */
  kind: string;
  caption?: string;
  headers: string[];
  rows: string[][];
  row_count: number;
  column_count: number;
  truncated: boolean;
}
export interface TablesResult {
  tab_id: number;
  url: string;
  tables: TableData[];
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

export type RecordingFormat = "mp4" | "webm" | "avi";
export interface RecordStartParams extends TabScoped {
  /** JPEG quality of captured frames (1-100). */
  quality?: number;
  max_width?: number;
  max_height?: number;
  /** Stop automatically after this many seconds (default 300). */
  max_secs?: number;
  format?: RecordingFormat;
}
export interface ToolRecordStartParams extends TabScoped {
  recording_id: string;
  quality?: number;
  max_width?: number;
  max_height?: number;
}
export interface RecordStartResult {
  recording_id: string;
  session_id: string;
  tab_id: number;
  max_secs: number;
}
export interface RecordStopParams extends SessionScoped {
  /** Override the output format chosen at start. */
  format?: RecordingFormat;
}
export interface RecordStopResult {
  recording_id: string;
  artifact: ArtifactInfo;
  frames: number;
  duration_ms: number;
  format: RecordingFormat;
  encoder: string;
  /** Why the recording ended: stopped | max_duration | session_ended | tab_closed */
  reason: string;
}
export interface RecordFrameEvent {
  session_id: string;
  recording_id: string;
  /** Base64 JPEG. */
  data: string;
  /** Capture time, epoch ms. */
  ts: number;
  width?: number;
  height?: number;
}

// ---------------------------------------------------------------------------
// Remote access (a CLI on another machine talking to this daemon)
// ---------------------------------------------------------------------------

export interface RemoteStatusResult {
  enabled: boolean;
  listening?: string;
  clients: Array<{ client_id: string; name: string; created_at: string; last_used_at?: string }>;
}

// ---------------------------------------------------------------------------
// Browser identity helpers (shared by extension UA parsing and daemon process lookup)
// ---------------------------------------------------------------------------

export const KNOWN_BROWSERS = [
  "chrome",
  "edge",
  "whale",
  "brave",
  "arc",
  "dia",
  "opera",
  "vivaldi",
  "yandex",
  "samsung",
  "chromium",
] as const;
export type KnownBrowser = (typeof KNOWN_BROWSERS)[number];

/** Map a process/app name (from lsof, ps, tasklist) to a vendor id. */
export function browserFromProcessName(name: string): KnownBrowser | undefined {
  const n = name.toLowerCase();
  if (n.includes("google chrome") || n === "chrome" || n.startsWith("chrome ")) return "chrome";
  if (n.includes("microsoft edge") || n.includes("msedge")) return "edge";
  if (n.includes("whale")) return "whale";
  if (n.includes("brave")) return "brave";
  if (n === "arc" || n.startsWith("arc ") || n.includes("arc helper") || n.includes("/arc.app/")) return "arc";
  if (n === "dia" || n.startsWith("dia ") || n.includes("dia helper") || n.includes("/dia.app/")) return "dia";
  if (n.includes("opera")) return "opera";
  if (n.includes("vivaldi")) return "vivaldi";
  if (n.includes("yandex")) return "yandex";
  if (n.includes("chromium")) return "chromium";
  return undefined;
}

/** Best-effort vendor detection from a user agent string and (optionally) UA-CH brands. */
export function browserFromUserAgent(ua: string, brands: string[] = []): BrowserMeta {
  const chromium = /Chrome\/(\d+)/.exec(ua)?.[1];
  const b = brands.map((s) => s.toLowerCase());
  const probes: Array<[RegExp, KnownBrowser]> = [
    [/Whale\/([0-9.]+)/, "whale"],
    [/Edg\/([0-9.]+)/, "edge"],
    [/OPR\/([0-9.]+)/, "opera"],
    [/Vivaldi\/([0-9.]+)/, "vivaldi"],
    [/YaBrowser\/([0-9.]+)/, "yandex"],
    [/SamsungBrowser\/([0-9.]+)/, "samsung"],
    [/Brave\/([0-9.]+)/, "brave"],
  ];
  for (const [re, name] of probes) {
    const m = re.exec(ua);
    if (m) return { name, version: m[1] ?? "", chromium, detected_by: "ua" };
  }
  for (const [needle, name] of [
    ["microsoft edge", "edge"],
    ["brave", "brave"],
    ["opera", "opera"],
    ["vivaldi", "vivaldi"],
    ["whale", "whale"],
    ["google chrome", "chrome"],
  ] as Array<[string, KnownBrowser]>) {
    if (b.some((x) => x.includes(needle))) return { name, version: chromium ?? "", chromium, detected_by: "brands" };
  }
  if (chromium) return { name: "chrome", version: chromium, chromium, detected_by: "ua" };
  return { name: "chromium", version: "unknown", detected_by: "ua" };
}

export function compareProtocol(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function protocolCompatible(peer: string): boolean {
  const [major] = peer.split(".");
  return major === PROTOCOL_VERSION.split(".")[0];
}

/** Normalise `@e12` / `e12` / `12` → `e12`. Returns null for non-ref targets (CSS selectors). */
export function parseRef(target: string): string | null {
  const m = /^@?e(\d+)$/.exec(target.trim());
  return m ? `e${m[1]}` : null;
}
