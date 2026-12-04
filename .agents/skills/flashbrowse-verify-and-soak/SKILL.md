---
name: flashbrowse-verify-and-soak
description: >-
  Run CI-parity formatting, clippy, workspace tests, Chrome provisioning checks,
  and the sequential MCP soak harness for flashbrowse. Use when verifying a
  change before completion, debugging test or soak regressions, or preparing a
  release.
---

# flashbrowse Verification & Soak Runbook

Run all checks sequentially on an idle machine when benchmarking or soaking.

## 1. Static & Unit/Integration Gates

```sh
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Note: `cdp_connection` and the Chrome integration tests use system Chrome or managed Chrome (`~/.cache/flashbrowse/chrome`); the Firefox BiDi suites (`flashbrowse-bidi/tests/bidi_connection.rs`, `flashbrowse-core/tests/firefox_bidi.rs`, `flashbrowse-mcp/tests/breaking_firefox_bidi.rs`, `flashbrowse-mcp/tests/mcp_firefox_e2e.rs`) need Firefox. Each skips when its browser is absent; `FLASHBROWSE_REQUIRE_TEST_DEPS=1` and `FLASHBROWSE_REQUIRE_FIREFOX=1` turn those skips into failures, which is what CI sets.

## 2. Browser Provisioning & Environment Check

```sh
cargo run --release --bin flashbrowse -- setup
cargo run --release --bin flashbrowse -- doctor
```

Use `doctor --json` for machine-readable checks. `doctor` exits `1` if a blocking check fails (missing Chromium, unwritable cache dir, low temp space/memory).

## 3. Sequential Soak Test (`scripts/soak.mjs`)

1. Build the release binary:
   ```sh
   cargo build --release --bin flashbrowse
   ```
2. Serve the test fixtures locally on port `8099`:
   ```sh
   python3 -m http.server 8099 --directory crates/flashbrowse-core/tests/fixtures &
   SERVER_PID=$!
   ```
3. Run the smoke soak (5 min). Before a release, run the two 30-minute soaks
   one after the other, never concurrently, with nothing else running:
   ```sh
   node scripts/soak.mjs \
     --minutes 5 \
     --url http://localhost:8099/ \
     --url https://example.com \
     --interval 200 \
     --bin target/release/flashbrowse \
     --out soak-report.json

   node scripts/soak.mjs --minutes 30 --url https://example.com --suite v15 \
     --out eval/results/soak-v1.7.0-chrome.json
   FLASHBROWSE_ENGINE=firefox node scripts/soak.mjs --minutes 30 \
     --url https://example.com --suite v15 \
     --out eval/results/soak-v1.7.0-firefox.json
   ```
4. Stop the fixture server (`kill "$SERVER_PID"`).

## 4. Validate Acceptance Thresholds

- `scripts/soak.mjs` exits non-zero if:
  - error rate > `5%`
  - latency drift (`last_tenth_p50_ms / first_tenth_p50_ms`) > `1.2x`
  - the memory gate fails, which is either RSS growth > `1.5x` **and** > 8 MiB,
    or a trend failure (`r2 >= 0.8`, a positive slope, and a one-hour
    projection above `1.5x` the baseline)
- Inspect `soak-report.json` (`memory.chrome_processes_end == 0`) and run:
  ```sh
  cargo run --release --bin flashbrowse -- stats --json
  ```
