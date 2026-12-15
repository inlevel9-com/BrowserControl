import { RpcFailure, type SnapshotResult, waitOptionsError } from "@browser-control/protocol";

/** Check user input before resolving a session or opening an MCP Agent Window. */
export function waitTimeout(method: string, params: Record<string, unknown>): number | undefined {
  if (!["tool.navigate", "tool.wait_for_element", "tool.wait_for_navigation"].includes(method)) return;
  const error = waitOptionsError(method, params);
  if (error) throw new RpcFailure(error);
  // Leave room for the daemon's 5s transport allowance and the IPC round trip.
  return Number(params.timeout_ms ?? 30_000) + 10_000;
}

export function describeSnapshot(r: SnapshotResult): string {
  const lines = [
    `# ${r.title}`,
    `# ${r.url}  (tab ${r.tab_id}, ${r.ref_count} refs, observation ${r.observation_id}${r.truncated ? ", TRUNCATED" : ""})`,
  ];
  const d = r.delta;
  if (d?.kind === "unchanged") lines.push(`[outline unchanged since ${d.base_id}]`);
  if (d?.kind === "patch") {
    const inserted = r.text ? r.text.split("\n").length : 0;
    lines.push(`[since ${d.base_id}, at line ${d.start_line} delete ${d.delete_count} and insert ${inserted}]`);
  }
  if (r.text) lines.push(r.text);
  if (r.dialog) lines.push(`! ${r.dialog.type} dialog open: ${JSON.stringify(r.dialog.message)}`);
  return lines.join("\n");
}
