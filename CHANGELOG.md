# BrowserControl release notes

[한국어](CHANGELOG.ko.md) · [User guide](README.md)

## v1.2.0 · 2026-12-15

You can read a page while slow images are still loading and request just the changed section when reading the same document again.
Both options are opt-in. By default, navigation still waits for `load` and snapshots still return the full outline.

### Performance measurements

| Measurement | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| Time for `open --wait domcontentloaded` to return with a 1.5-second image delay | 1,614 ms | 118 ms | 92.7% |
| Snapshot JSON size when the page stayed the same | 779 bytes | 215 bytes | 72.4% |
| Snapshot JSON size after one status line changed | 782 bytes | 265 bytes | 66.1% |

We compared BrowserControl [`7a86288`](https://github.com/inlevel9-com/BrowserControl/commit/7a86288f99541f183fc3d4fe81e42cb321d01db1) with this update on macOS using Node.js 22.23.5 and Chrome for Testing 159.
With the session already running, we timed the CLI command on a local page and took the median of five runs per build after one warm-up.
The image continues loading after the command returns.

For each page state, we compared the previous full snapshot with the new `--since` response, both serialized as compact JSON.
The browser still reads the page on each request. Response size depends on the page and how much changed.

### Using the new behavior

- **Read the page early** with `bctl open https://example.com --wait domcontentloaded`.
  We fixed an issue where `open` still waited for images with this option. The same option is now available on `bctl wait nav`.
- **Wait for a dynamic result** with a command such as `bctl wait element "#results" --state visible`.
  The default check interval dropped from 150 ms to 100 ms. Set `--poll-ms` to any integer from 16 to 2,000.
- **Check the same tab and scope again** by passing the latest `observation_id` from `bctl snapshot --json` to
  `bctl snapshot --since <observation_id> --json`. The result reports `unchanged` or provides a `patch` with replacement lines.
  An expired ID or an oversized patch yields a full outline. Use the new response ID for the next call.
- **MCP clients** can pass `wait_until` to `browser_open` and `browser_wait`, and `since` to `browser_snapshot`.

### Input and tab protection

- Element references stay unique across tabs and documents within a session. A covered click target blocks the click. A failed focus check stops keys from going to the wrong element.
- Typing continues when a live search field updates the URL in place. On a US keyboard layout, `Shift+a` and `Shift+1` now produce `A` and `!` respectively.
- `fill --submit` stops before pressing Enter if a date field transfers focus to another button. The field value may already have changed.
- `type --delay` checks tab ownership before each character. Stopping the session or returning the tab interrupts the remaining input.
- Snapshots mask one-time codes, card numbers and card security codes in fields identified by `autocomplete`.
- **Stop** cancels pending actions that have yet to reach the browser. Resuming the session leaves those actions canceled.
- If the browser cannot confirm that a borrowed tab was returned, the Agent Window stays open and the result lists the tab in `unreturned_tabs`.

### Check existing automation

- The CLI and daemon now use `ws` 8.23.2. Rebuild and restart the daemon to pick up the fix for [memory exhaustion in ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
- `open`, `back`, `forward` and `reload` now exit with code 1 on timeout. MCP reports timeouts as tool errors.
  Scripts using `&&` or `set -e` may stop here. Check the tab before retrying because navigation can still finish later.
- Invalid CSS selectors and unknown element references now produce errors. Element waits report the last observed state in `attached` and `visible`.
- The wire protocol is now 1.2. When updating from source, finish active tasks, run `pnpm build`, restart the daemon and reload `packages/extension/dist` in the browser's extensions manager.

[CLI examples](README.md#watch-a-changing-page) · [Applying snapshot changes](docs/protocol.md#compact-snapshots) · [Tencent BrowserSkill comparison in Korean](docs/browserskill-comparison.ko.md)
