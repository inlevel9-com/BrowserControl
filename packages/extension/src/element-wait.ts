import type { WaitForElementParams, WaitForElementResult } from "@browser-control/protocol";

type Probe = { attached: boolean; visible: boolean };

export async function waitForElement(
  tabId: number,
  { state = "visible", timeout_ms = 10_000, poll_ms = 100 }: WaitForElementParams,
  probe: () => Promise<Probe>,
): Promise<WaitForElementResult> {
  const start = performance.now();
  const deadline = start + timeout_ms;
  let last: Probe | undefined;
  // Keep one timeout for the whole wait, including a renderer that never replies.
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeout_ms);
  });
  let matched = false;
  try {
    while (performance.now() < deadline) {
      const sample = await Promise.race([probe(), expired]);
      if (!sample || performance.now() >= deadline) break;
      last = sample;
      const states = { ...sample, hidden: !sample.visible, detached: !sample.attached };
      matched = states[state];
      if (matched) break;
      const remaining = deadline - performance.now();
      if (remaining <= 1) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(poll_ms, remaining - 1)));
    }
    return {
      tab_id: tabId, matched, elapsed_ms: Math.round(performance.now() - start),
      attached: last?.attached ?? null, visible: last?.visible ?? null,
    };
  } finally {
    clearTimeout(timer!);
  }
}
