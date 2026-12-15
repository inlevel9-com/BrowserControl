import type { SnapshotParams, SnapshotResult } from "@browser-control/protocol";

interface Baseline {
  snapshot: SnapshotResult;
  mode: SnapshotParams["mode"];
  root?: string;
  maxChars: number;
}

// The caller keeps only one baseline per session, in memory. Always compare fresh
// outlines, including CSS-only changes, and never use a patch as the next baseline.
export class SnapshotHistory {
  private previous?: Baseline;

  capture(params: SnapshotParams, current: SnapshotResult, previousId: string): SnapshotResult {
    const base = this.previous;
    const mode = params.mode ?? "interactive";
    const root = params.root;
    const maxChars = params.max_chars ?? 40_000;
    this.previous = current.truncated || current.text.length > 200_000
      ? undefined
      : { snapshot: current, mode, root, maxChars };
    if (!this.previous || !base || !params.since || params.since !== previousId ||
        params.since !== base.snapshot.observation_id || base.snapshot.tab_id !== current.tab_id ||
        base.snapshot.url !== current.url || base.snapshot.title !== current.title ||
        base.mode !== mode || base.root !== root || base.maxChars !== maxChars) return current;

    const base_id = params.since;
    if (base.snapshot.text === current.text) {
      return { ...current, text: "", delta: { kind: "unchanged", base_id } };
    }
    // One contiguous splice is linear even on large tables. If changes are
    // spread across the page and the patch would be bigger, return the outline.
    const before = base.snapshot.text ? base.snapshot.text.split("\n") : [];
    const after = current.text ? current.text.split("\n") : [];
    const limit = Math.min(before.length, after.length);
    let start = 0;
    while (start < limit && before[start] === after[start]) start++;
    let tail = 0;
    while (tail < limit - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    const text = after.slice(start, after.length - tail).join("\n");
    const delta = { kind: "patch" as const, base_id, start_line: start + 1, delete_count: before.length - start - tail };
    if (text.length + JSON.stringify({ delta }).length >= current.text.length) return current;
    return { ...current, text, delta };
  }
}
