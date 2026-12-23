# Architecture

flashbrowse is a Rust workspace that builds one binary, `flashbrowse`, plus an
MCP stdio server mode. It drives Chrome over the DevTools Protocol (CDP) and
turns the accessibility tree into a compact action tree for LLM agents.

## Crates

| Crate | Responsibility |
| --- | --- |
| `flashbrowse-cdp` | Raw CDP JSON-RPC over WebSocket, browser launcher, transport, protocol types. Browser-level `flatten` sessions multiplex page targets. |
| `flashbrowse-bidi` | Firefox BiDi groundwork: binary discovery and launch. Production sessions remain Chrome. |
| `flashbrowse-core` | `BrowserSession`, the `BrowserDriver`/`CdpDriver` seam, accessibility tree compression and rendering, request interceptor, stealth script, observability, paths, URL normalization. |
| `flashbrowse-mcp` | MCP JSON-RPC stdio server with a serial `SessionHandle`. |
| `flashbrowse-cli` | CLI commands (`flashbrowse`) and persistent session files. |

`scripts/soak.mjs` is the long-running soak harness used locally and in CI.

## Runtime flow

1. The CLI or MCP server parses the request and normalizes the URL
   (`url_norm`): `https` is assumed for bare hosts, `http` for local hosts,
   an explicit scheme is never rewritten.
2. `BrowserSession::open` launches or attaches to Chrome through
   `flashbrowse-cdp`, then applies per-session CDP state: the stealth script
   (`Page.addScriptToEvaluateOnNewDocument`) and the blocked URL list
   (`Network.setBlockedURLs`).
3. The settle loop polls the page until the accessibility tree is final
   (`readyState`, DOM quiet time, non-empty AX tree, stable content
   fingerprint), then compresses it: duplicates are removed, document order is
   rebuilt depth-first, and an ephemeral `ActionMap` assigns IDs to actionable
   nodes.
4. The compressed tree is rendered into the text the agent sees. Every `open`
   and `act` rebuilds the action map; a failed navigation invalidates the tree
   so stale IDs fail with `ActionNotFound`.
5. `act` resolves an action ID and performs the CDP input (click, type, select,
   scroll). Native `<select>` popups are avoided with `Runtime.callFunctionOn`.
6. `browser_screenshot` runs in the same session: it temporarily lifts the
   font/image block, waits for network idle and image readiness, restores the
   scroll position, and captures the page.

## Network policy

The interceptor blocks trackers, fonts and images by default (`agent-default`),
and additionally audio/video in `text-only`. JavaScript and CSS are never
blocked: blocking CSS leaks `display:none` / `visibility:hidden` content into
the accessibility tree. `full-render` keeps only trackers blocked.

Precedence: `--resource-policy` > `--full-render` / `--text-only` >
`FLASHBROWSE_RESOURCE_POLICY` > `agent-default`. Conflicting flags fail loudly.

MCP URLs are allowlisted after normalization: `http://`, `https://`, `data:` and
`about:blank`. `file://` remains CLI-only.

## State and observability

- Persistent sessions: `~/.cache/flashbrowse/sessions/<id>.json` (CLI).
- Metrics: every CLI command and MCP tool call appends a `MetricRecord` to
  `~/.cache/flashbrowse/metrics.jsonl`; `flashbrowse stats` aggregates it.
- Logs go to stderr only, so stdout stays pure JSON-RPC for MCP.
  `--log-format json` emits one JSON object per line.

## Limits and invariants

Timeouts and buffer caps: 15 s CDP call timeout, 32 MiB maximum CDP frame,
1 MiB MCP line cap, 120 s outer `tools/call` timeout.

`AGENTS.md` lists the invariants that changes must preserve: never drop visible
text, document order, no accuracy trade for speed, no em or en dashes anywhere,
sequential benchmarks, and settle exit conditions.

## Build and test

```sh
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
node scripts/soak.mjs --minutes 5 --url <url>
```

CI (`.github/workflows/ci.yml`) runs these on Linux, macOS and Windows, a
5-minute soak on Linux, and `cargo audit`. The release workflow builds the five
targets and publishes assets on `v*` tags.
