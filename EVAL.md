# flashbrowse evaluation results

Measured on 2026-12-01 (UTC) on `Intel(R) Core(TM) i7-7700K CPU @ 4.20GHz`
(`linux/x64`, Node `v26.14.0`) against `flashbrowse 1.6.1` (git `1e50ba1`,
`target/release/flashbrowse` `sha256: 112e5294b930710cb270cb73a6d5e003eed9541abd2b734b6e9068d75ff2a80d`,
Chrome `/usr/bin/google-chrome-stable` `147.0.7727.116`, Playwright Chromium
`159.0.8154.6`).

The measurements below are recorded for the `v1.6.1` baseline commit and binary.
They are not release-gate evidence for the current `v1.7.0` source tree.

## Release gates

| Gate | Result |
|------|--------|
| `cargo fmt --check` | pass |
| `cargo clippy --workspace --all-targets -- -D warnings` | pass |
| `cargo test --workspace` | pass (all browser tests; `fidelity_across_fixtures` included) |
| `flashbrowse doctor --json` | pass |
| `(cd eval && npm test)` | pass (31/31: unit tests, fake-LLM E2E, 7/7 capability tasks on Arm A & Arm E) |
| `node eval/with-fixtures.mjs -- npm run verify -- --base http://127.0.0.1:8099` | recorded pass (`22` fixture pages were checked; `10` external URL tasks were schema and expression checked offline, not opened) |
| `scripts/soak.mjs` 5 min (re-run post-loadshed) | pass (0% errors, drift 0.996x). See `eval/results/soak-smoke.json` |

## WP2: Fidelity oracle (zero LLM)

`scripts/fidelity.mjs` on all fixture pages (`http://127.0.0.1:8099/`). **100%
text recall** (0 missing strings). Raw vs compressed, measured 2026-11-30 against
the v1.6.1 binary:

| Page | Static texts checked | Raw | Tree | Reduction |
|------|---------------------|-----|------|-----------|
| index.html | 35 | 75.3 KB | 5.1 KB | 93.2% |
| forms.html | 7 | 18.1 KB | 0.8 KB | 95.4% |
| table.html | 1 | 121.1 KB | 2.1 KB | 98.3% |
| a11y.html | 0 | 13.5 KB | 0.5 KB | 96.0% |
| unicode.html | 3 | 6.3 KB | 0.6 KB | 90.1% |
| shadow.html | 3 | 5.0 KB | 0.3 KB | 93.7% |
| frames.html | 3 | 5.7 KB | 0.3 KB | 94.3% |
| spatial.html | 6 | 6.7 KB | 0.4 KB | 94.5% |

Full JSON: [`eval/results/fidelity-report.json`](eval/results/fidelity-report.json).

Rust integration test `fidelity_across_fixtures` in CI encodes the same rules.

## WP3: Observation arm sizes (chars, fixture subset)

`eval/arm-sizes.mjs` measures CLI `dump` observations (`flat` compressed flat,
`b` compressed nested, `c` full nested, `d` full flat) and Playwright
`ariaSnapshot()` (`e`) across all **20 HTML fixtures** (re-measured 2026-12-01,
including the 6 capability fixtures). `eval/run.mjs` scores only live Arm `a`
(MCP `render_nested`) and Arm `e` (Playwright); dump observations do not carry
action handles for the live MCP session.

| Fixture | CLI flat (`a`) | Nested (`b`) | Full nested (`c`) | Full flat (`d`) | Playwright (`e`) |
|---------|----------------|--------------|-------------------|-----------------|------------------|
| table.html | 1573 | 2135 | 15640 | 8448 | 4983 |
| index.html | 4709 | 5269 | 18392 | 15266 | 5850 |
| forms.html | 661 | 859 | 1855 | 1335 | 554 |
| console-network.html | 544 | 630 | 1631 | 1309 | 452 |
| multi-form.html | 362 | 466 | 1029 | 723 | 243 |
| delayed.html | 297 | 333 | 851 | 689 | 103 |

Nested formatting adds ~15 to 40% on small pages; full tree (`c`/`d`) is
3 to 10x larger on dense pages. Full 20-fixture table:
[`eval/results/arm-sizes.json`](eval/results/arm-sizes.json).

## WP4: Initial-state criterion checks (zero LLM, 2026-12-03)

`eval/run.mjs --dry-run` opens each task and runs its success criteria on the
live browser with no LLM actions taken. These counts describe initial page
state, not interactive agent solvability, so the column is `criteria_met` and
not a pass rate: `report.mjs` refuses to summarize a dry run unless
`--initial-state` is passed.

| Suite | Arm | Criteria met | Needs actions | Artifact |
|-------|-----|--------------|---------------|----------|
| `tasks/pilot` | `a` (MCP) | **8/10** | `forms-select-france`, `shadow-button` | [`eval/results/mcp-pilot-dry-run.json`](eval/results/mcp-pilot-dry-run.json) |
| `tasks/pilot` | `e` (Playwright) | **8/10** | `forms-select-france`, `shadow-button` | [`eval/results/pw-pilot-dry-run.json`](eval/results/pw-pilot-dry-run.json) |
| `tasks/stress-local` | `a` (MCP) | **1/5** | `contenteditable-type`, `lazy-tab-two`, `many-buttons-37`, `modal-fill` | [`eval/results/mcp-stress-dry-run.json`](eval/results/mcp-stress-dry-run.json) |
| `tasks/capabilities` | `a` (MCP) | **0/7** | all 7 require interactive tool calls; 7/7 verified solvable in `eval/tests/capabilities.test.mjs` | [`eval/results/mcp-capabilities-dry-run.json`](eval/results/mcp-capabilities-dry-run.json) |

Reproduce any row with
`node eval/report.mjs --in <artifact> --out <file> --initial-state`.

## WP5: Post-v1.6.1 LLM benchmark (OpenRouter)

Provider: OpenRouter (`eval/lib/llm.js`), model `nvidia/nemotron-3.5-super-vl:free`,
temperature `0`, `--tool-set full` excluding `browser_evaluate` (`17` MCP tools,
schema `12,118` chars; `8` Playwright tools for Arm `e`, schema `4,618` chars).
Sequential runs (`repeats=1` and `repeats=3`), zero `harness_error` or rate-limit
failures.

### Pilot: live flashbrowse MCP (Arm A) vs live Playwright (Arm E)

10 fixture tasks (`eval/tasks/pilot/`):

| Arm | Repeats | Pass | Rate | Avg Turns | In Tokens | Out Tokens | p50 ms | p95 ms | Avg Obs Chars | Taxonomy | Artifact |
|-----|---------|------|------|-----------|-----------|------------|--------|--------|---------------|----------|----------|
| `a` (live MCP nested) | 3 | **30/30** | **100.0%** | 2.47 | 362,199 | 14,646 | 6,195 | 18,695 | 1,518 | `pass=30` | [`v1.6.1-pilot-nemotron-arm-a-r3.json`](eval/results/v1.6.1-pilot-nemotron-arm-a-r3.json) |
| `e` (live Playwright) | 3 | **27/30** | **90.0%** | 2.53 | 199,375 | 14,938 | 8,188 | 38,614 | 2,082 | `pass=27`, `grounding=2`, `tool_error=1` | [`v1.6.1-pilot-nemotron-arm-e-r3.json`](eval/results/v1.6.1-pilot-nemotron-arm-e-r3.json) |
| `a` (live MCP nested) | 1 | **9/10** | **90.0%** | 2.10 | 105,077 | 4,592 | 4,513 | 35,925 | 1,421 | `pass=9`, `max_turns=1` (`forms-select-france`) | [`v1.6.1-pilot-nemotron-arm-a.json`](eval/results/v1.6.1-pilot-nemotron-arm-a.json) |
| `e` (live Playwright) | 1 | **9/10** | **90.0%** | 2.00 | 53,435 | 5,501 | 8,343 | 28,232 | 2,219 | `pass=9`, `grounding=1` (`a11y-read-more-count`) | [`v1.6.1-pilot-nemotron-arm-e.json`](eval/results/v1.6.1-pilot-nemotron-arm-e.json) |

In the 3-repeat sweep, Arm `a` achieved **30/30** with **27%** fewer observation
characters per run than Playwright (`1,518` vs `2,082`, `27.1%` reduction) and
**24%** lower median wall latency (`6,195` ms vs `8,188` ms; p95 `18,695` ms vs
`38,614` ms). Arm `e` failed all 3 repeats of `a11y-read-more-count` by clicking
a `Read more` link (`/a` -> 404). Input tokens are higher on Arm `a` primarily
because the 17-tool MCP schema (`12,118` chars) is larger than the 8-tool
Playwright subset (`4,618` chars); `--tool-set minimal` isolates observation
token costs from schema size. Note also that 8/10 `pilot` tasks pass initial-state
checks at turn 0 (`tasks/capabilities/` tests interactive tool workflows). The
runner no longer scores such a run as a pass: a run whose criteria already held
without a single tool call is recorded as `no_tool_calls` (a dry run as
`dry_run`), with the raw verdict kept in `criteria_met`. A zero-tool-call run
whose criteria failed is still a real failure and keeps its own category. The
historical numbers in this table predate that rule and would be lower under it.
The
live runs below cover one free tool-calling model (`nvidia/nemotron-3.5-super-vl:free`);
additional frontier models can be added with the same runner command.

### Withdrawn dump-arm task scores

The earlier dump-arm trajectories used action IDs from a separate CLI
`flashbrowse dump` process, then executed those IDs against the live MCP
session. Those IDs were not grounded in the live session's `ActionMap`; their
success rates and failure details are withdrawn. The artifacts retain run
records for provenance and carry a machine-readable `validity.status` of
`withdrawn`; the report generator rejects them and the summary excludes them.
Dump output sizes remain measurable in WP3 because that measurement does not
execute actions. Withdrawn files:
[`flat`](eval/results/v1.6.1-pilot-nemotron-arm-flat-t0.json),
[`b`](eval/results/v1.6.1-pilot-nemotron-arm-b-t0.json),
[`c`](eval/results/v1.6.1-pilot-nemotron-arm-c-t0.json),
[`d`](eval/results/v1.6.1-pilot-nemotron-arm-d-t0.json), and the pre-v1.6.1
[`b`](eval/results/pilot-nemotron-arm-b.json) and
[`c`](eval/results/pilot-nemotron-arm-c.json) runs.

### Capabilities suite (`eval/tasks/capabilities/`, 7 tasks, `repeats=1`)

Exercises `browser_fill_form`, `browser_wait_for` (light DOM and open shadow DOM),
native `window.prompt` dialogs, multi-tab popup switching (`browser_tabs`), and
hidden `browser_console` / `browser_network` grounding:

| Arm | Pass | Rate | Avg Turns | In Tokens | Out Tokens | p50 ms | p95 ms | Avg Obs Chars | Taxonomy | Artifact |
|-----|------|------|-----------|-----------|------------|--------|--------|---------------|----------|----------|
| `a` (live MCP) | **7/7** | **100.0%** | 4.00 | 136,188 | 2,821 | 8,545 | 23,629 | 1,805 | `pass=7` | [`v1.6.1-capabilities-nemotron-arm-a.json`](eval/results/v1.6.1-capabilities-nemotron-arm-a.json) |
| `e` (live Playwright) | **6/7** | **85.7%** | 4.29 | 70,857 | 2,982 | 8,137 | 75,762 | 1,585 | `pass=6`, `max_turns=1` (`network-failed-url-grounding`) | [`v1.6.1-capabilities-nemotron-arm-e.json`](eval/results/v1.6.1-capabilities-nemotron-arm-e.json) |

Batch form-fill ablation on `fill-form-batch` (5-field form + submit, Arm `a`):
- `--tool-set full` (`browser_fill_form` enabled, schema `12,118` chars): pass in **3 turns**, **2 tool calls**, `317` output tokens, **`7,465` ms**.
- `--tool-set minimal` (`browser_open` + `browser_act` only, schema `2,133` chars): pass in **6 turns**, **9 tool calls**, `1,681` output tokens (**5.3x** more), **`54,651` ms** (**7.3x** slower). Artifact: [`v1.6.1-fill-form-minimal-nemotron-arm-a.json`](eval/results/v1.6.1-fill-form-minimal-nemotron-arm-a.json).

### Historical pre-v1.6.1 OpenRouter pilot (stale, kept for provenance)

Recorded before the `v1.6.1` fixes and harness changes. It used a hard-coded
tool set, separate CLI dump observations for some arms, and an asymmetric
Playwright action surface. Its task scores are omitted because they are not
comparable and some action IDs were not grounded in the live session.

## Artifacts

- [`eval/results/fidelity-report.json`](eval/results/fidelity-report.json)
- [`eval/results/arm-sizes.json`](eval/results/arm-sizes.json)
- [`eval/results/agent-summary.json`](eval/results/agent-summary.json)
- [`eval/results/mcp-pilot-dry-run.json`](eval/results/mcp-pilot-dry-run.json)
- [`eval/results/pw-pilot-dry-run.json`](eval/results/pw-pilot-dry-run.json)
- [`eval/results/mcp-stress-dry-run.json`](eval/results/mcp-stress-dry-run.json)
- [`eval/results/mcp-capabilities-dry-run.json`](eval/results/mcp-capabilities-dry-run.json)
- [`eval/results/v1.6.1-pilot-nemotron-arm-a-r3.json`](eval/results/v1.6.1-pilot-nemotron-arm-a-r3.json)
- [`eval/results/v1.6.1-pilot-nemotron-arm-e-r3.json`](eval/results/v1.6.1-pilot-nemotron-arm-e-r3.json)
- [`eval/results/v1.6.1-pilot-nemotron-arm-a.json`](eval/results/v1.6.1-pilot-nemotron-arm-a.json)
- [`eval/results/v1.6.1-pilot-nemotron-arm-e.json`](eval/results/v1.6.1-pilot-nemotron-arm-e.json)
- [`eval/results/v1.6.1-capabilities-nemotron-arm-a.json`](eval/results/v1.6.1-capabilities-nemotron-arm-a.json)
- [`eval/results/v1.6.1-capabilities-nemotron-arm-e.json`](eval/results/v1.6.1-capabilities-nemotron-arm-e.json)
- [`eval/results/v1.6.1-fill-form-minimal-nemotron-arm-a.json`](eval/results/v1.6.1-fill-form-minimal-nemotron-arm-a.json)
- [`eval/results/soak-smoke.json`](eval/results/soak-smoke.json)
- [`eval/results/pilot-nemotron-arm-a.json`](eval/results/pilot-nemotron-arm-a.json)
- [`eval/results/pilot-nemotron-arm-e.json`](eval/results/pilot-nemotron-arm-e.json)
- [`eval/results/pilot-ling-arm-a.json`](eval/results/pilot-ling-arm-a.json)
