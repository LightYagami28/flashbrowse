<p align="center">
  <img src="https://raw.githubusercontent.com/nhrbuilds/flashbrowse/main/assets/icon.png" alt="flashbrowse icon" width="128" height="128">
</p>

# flashbrowse

A single-binary browser controller and token-compression engine for LLM agents,
written in Rust. Official documentation is at [nhrdev.com/flashbrowse/docs](https://nhrdev.com/flashbrowse/docs).

- Uses Chrome through the Chrome DevTools Protocol (default, with POSIX pipe
  transport where supported and WebSocket transport for attachment and
  persistent sessions) or Firefox natively through WebDriver BiDi (`--engine firefox`).
- Compresses the accessibility tree into an action-oriented text view while
  preserving visible content and document order.
- Provides a native MCP stdio server for Claude Code, Cursor, Codex, and other
  MCP clients.
- Runs without Python, Node, or JVM dependencies. Chrome or Firefox is a
  separate system dependency: `flashbrowse setup` downloads a managed Chrome
  for Testing build, or point flashbrowse at an installed Chrome or Firefox.

Stealth helps with basic bot checks, but does not hide canvas, audio, or TLS
fingerprints. `select` matches an option's text or value. Markdown extraction
is lightweight and does not replace a full article parser.

Firefox WebDriver BiDi sessions are available via `--engine firefox` (or
`FLASHBROWSE_ENGINE=firefox`), `--firefox-path`/`FIREFOX_PATH`, and `--bidi-url`,
launching headless Firefox directly without `geckodriver`. See the
[usage guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/usage.md)
and [architecture guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/architecture.md).

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/nhrbuilds/flashbrowse/main/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/nhrbuilds/flashbrowse/main/install.ps1 | iex
```

If Chrome is already installed, `flashbrowse setup` is optional. Otherwise,
download managed Chrome once, then open a page or start the MCP server:

```sh
flashbrowse setup
flashbrowse open https://example.com
flashbrowse mcp
```

Firefox is not installed by `flashbrowse setup`. Install Firefox separately,
then select it for a command with `--engine firefox` or set
`FLASHBROWSE_ENGINE=firefox` for an MCP server. Pass `--firefox-path` or
`FIREFOX_PATH` when it is not discoverable on `PATH`.

On Linux, `flashbrowse setup` downloads a browser binary but installs no system
packages. Chrome needs its own shared libraries, and the section below lists
them. macOS and Windows need nothing extra for the browser.

Or install from this repository with Cargo:

```sh
cargo install --locked --git https://github.com/nhrbuilds/flashbrowse flashbrowse-cli
```

flashbrowse is not published on crates.io, npm, or Homebrew.

See the [official documentation](https://nhrdev.com/flashbrowse/docs) or the repository
[usage guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/usage.md)
for CLI commands, browser profiles, contexts, files, dialogs, and MCP setup.

## Requirements and platform support

These are runtime requirements for the prebuilt `flashbrowse` binaries, not the
development setup for this repository.

- **Native release targets:** Linux x86_64 and aarch64 with glibc 2.39 or newer,
  macOS x86_64 and arm64, and Windows x86_64. The glibc requirement applies only
  to Linux.
- **Browser:** Chrome or Chromium (default, or managed Chrome for Testing from
  `flashbrowse setup`), or Firefox with `--engine firefox` (WebDriver BiDi).
  CI provisions Firefox 161.0 for integration coverage. Chrome benchmarks and
  soaks recorded here used Chrome 147.

The Linux binaries are dynamically linked to glibc. They are not fully static
binaries.

## Native runtime packages

Two separate things need system libraries, and neither installs the other.

`flashbrowse` itself is small: it links glibc, `libgcc_s`, and `libm`. Chrome is a
much larger dependency that links its own set. `flashbrowse setup` downloads a
browser binary and unpacks it; it does not install packages, and installing
Chrome does not install `flashbrowse`'s libraries. On a minimal Linux image you
need both lists.

`flashbrowse doctor` honors `--chrome-path`/`CHROME_PATH`, launches a browser
session, and checks its version. This catches binaries that print a version but
cannot start a session. If `flashbrowse open` still fails with
`Chromium exited before publishing DevTools WebSocket URL`, check the libraries
directly:

```sh
ldd ~/.cache/flashbrowse/chrome/chrome-headless-shell | grep 'not found'
```

**Arch Linux, x64 or arm64:**

```sh
sudo pacman -Syu --needed --noconfirm glibc libgcc alsa-lib at-spi2-core dbus glib2 libdrm \
  expat libffi mesa nspr nss pcre2 systemd-libs util-linux-libs libx11 libxau \
  libxcb libxcomposite libxdamage libxdmcp libxext libxfixes libxi libxkbcommon \
  libxrandr libxrender zlib fontconfig ttf-liberation
```

For text layout in screenshots and PDFs, install `fontconfig` and at least one
general-purpose font package. In a local 300x60 heading fixture, the PNG was
1424 bytes without a system font and 1623 bytes with one; other pages and fonts
will differ. For example, Arch users can install `noto-fonts`.

**Ubuntu or Debian, x64 or arm64:**

```sh
sudo apt-get update
sudo apt-get install -y libglib2.0-0t64 libnss3 libnspr4 libatk1.0-0t64 \
  libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libexpat1 libgbm1 libx11-6 \
  libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 \
  libxrandr2 libasound2t64 libudev1 libdrm2 libxrender1 libxau6 libxdmcp6 libxi6 \
  libpcre2-8-0 libffi8 libgcc-s1 zlib1g libmount1 libsystemd0 libblkid1 \
  fontconfig fonts-liberation
getconf GNU_LIBC_VERSION
```

The reported glibc version must be 2.39 or newer. The install command does not
make an older distribution meet that minimum; install glibc 2.39 or newer and the
package providing `libgcc_s.so.1`. Linux musl is not supported by the prebuilt
GNU executables.

The `*t64` names are the 64-bit `time_t` transition on Ubuntu 24.04 and Debian 13.
On Ubuntu 22.04 and Debian 12, drop the `t64` suffix: `libglib2.0-0`,
`libatk1.0-0`, `libatk-bridge2.0-0`, `libatspi2.0-0`, `libasound2`.

The Debian package names above are not valid input for Fedora or openSUSE.
Use the package names and commands for the RPM distribution (`dnf` or
`zypper`), then run `flashbrowse doctor` to verify Chrome can start.
`flashbrowse setup` does not install system packages or manage a distro
dependency manifest.

**macOS:** The executable and the browser use only macOS system libraries
(`/usr/lib`, `/System/Library/Frameworks`, and the browser's own bundled
`libvk_swiftshader`/`libvulkan`/`libEGL`/`libGLESv2`). No extra system package is
required, with no Homebrew or MacPorts dependency.

**Windows x64:** `flashbrowse.exe` uses the Microsoft Visual C++ runtime, so the
x64 redistributable is required. Install it if it is missing:

```powershell
winget install --id Microsoft.VCRedist.2015+.x64 --exact
```

See Microsoft's [latest supported Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) for the official download and details.

On Linux musl, Windows arm64, or another unsupported target, install a compatible
`flashbrowse` executable separately, or build from source ([below](#build-from-source)).

## Build from source

```sh
git clone https://github.com/nhrbuilds/flashbrowse
cd flashbrowse
cargo build --release
./target/release/flashbrowse setup
./target/release/flashbrowse open https://example.com
```

Chrome discovery checks `--chrome-path`, `CHROME_PATH`, and `CHROME_BINARY`
before system and managed installations. Set `CHROME_PATH=/path/to/chrome`
when Chrome is installed outside the usual locations.

The release configuration prioritizes binary size with `opt-level = "z"`, LTO,
one codegen unit, and symbol stripping. The ZIP Zopfli encoder and tar
extended-attribute support are disabled. ZIP DEFLATE reading and update archive
handling remain available. Panic unwinding is retained for recovery paths. The
repository does not contain a matched v1.4.0 and v1.5.0 executable-size
measurement, so it does not claim a measured release-to-release size reduction.
See [release notes](https://github.com/nhrbuilds/flashbrowse/blob/main/CHANGELOG.md)
and [release checks](https://github.com/nhrbuilds/flashbrowse/blob/main/RELEASE.md).

## What changed in v1.6.0

- PDF export uses the same faithful-render preparation as
  `browser_screenshot`. It attempts to re-request images and CSS webfonts
  blocked during page load, then waits up to `timeout_ms` for network, image,
  and font readiness before printing. Integration coverage includes a
  cross-origin stylesheet with a signed font URL. Recovery is best-effort for
  each page; unsupported font-loading patterns or unavailable resources can
  still leave fallback fonts or missing images. Previously an `agent-default`
  export embedded no images and never waited for webfonts.
- `browser_pdf` gains paper size and margins (`paper_width`, `paper_height`,
  `margin_*`, in inches) and `prefer_css_page_size`, defaulting to US Letter
  with 1 cm margins. Only readiness polling is bounded by `timeout_ms`, after
  resource and lazy-content preparation; preparation time is additional. If
  the polling deadline expires, capture proceeds on a best-effort basis. MCP's
  120-second `tools/call` deadline covers execution; after a timed-out capture
  is aborted, recovery waits up to 16 seconds for policy restoration, and
  context cleanup can add more time before an error reply.
- PDF preparation handles documents without an HTML body and restores the
  page's original scroll position.
- Screenshots also wait for font readiness; they previously checked network and
  images only.
- Version 1.5.1 fixed network request/response ordering so HTTP failures stay
  visible in `browser_network` during request bursts, and reorganized the
  source tree into smaller modules with dedicated guides.

The [usage guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/usage.md)
describes the supported browser and MCP features. The [benchmark report](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/benchmarks.md) separates historical
measurements, release results, and development soaks.

## Project structure

The workspace uses Rust modules organized around responsibilities rather than a
single large session or tool file:

| Crate | Responsibility |
|---|---|
| `flashbrowse-cdp` | Chrome launch, CDP protocol calls, event handling, and transport |
| `flashbrowse-bidi` | Firefox launch, WebDriver BiDi protocol calls, event handling, and WebSocket transport |
| `flashbrowse-core` | Browser session, actions, tree compression, policies, and observability |
| `flashbrowse-mcp` | MCP framing, request recovery, and tool handlers |
| `flashbrowse-cli` | CLI commands and persistent session files |

See the [architecture guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/architecture.md)
for module responsibilities and change entry points.

## Current feature scope

- **Firefox through BiDi:** selectable with `--engine firefox` or
  `FLASHBROWSE_ENGINE=firefox`; Chrome CDP remains the default. Firefox 161.0
  is provisioned in CI for integration coverage. This is compatibility
  coverage, including live same-origin and cross-origin in-process iframe
  tree/action regressions, not a matched performance or live-site accuracy
  benchmark. An out-of-process (cross-site) iframe is not covered: its content
  is absent from the tree, so it has no action IDs.
- **Set-of-marks screenshots:** `browser_screenshot` accepts `marks: true` and
  returns a PNG with a numbered tag drawn on every action ID that intersects
  the capture, plus a text list of those marks. The numbers are the same
  `action_id` values `browser_act` accepts. Labels are composited after
  capture, so the page, the accessibility tree, and later screenshots are
  untouched.
- **Combobox selection:** `select` drives a native `<select>` without opening
  its popup, and a framework combobox (`role="combobox"`,
  `aria-haspopup="listbox"`, or a wrapper around one) with real clicks,
  including options inside open shadow roots and comboboxes that only render
  options after typing. A text that matches no option is now an error instead
  of a silent no-op.
- **Known gaps:** a framework combobox cannot select an option inside a closed
  shadow root, because the option search cannot see it. An out-of-process
  (cross-site) iframe is not in the accessibility tree at all, so nothing inside
  it has an action ID. A same-host cross-origin iframe is in-process and works.
  Both limits are locked by
  `crates/flashbrowse-core/tests/select_limitations.rs`.
- **Release evidence:** v1.7.0 paired per-engine reliability soak reports are
  retained in [docs/benchmarks.md](docs/benchmarks.md). They are not a matched
  performance or live-site accuracy benchmark.

### Good contributor areas

- Add small HTML fixtures and focused regression coverage for dialogs, popups,
  file transfer, storage isolation, shadow roots, and form interactions.
- Improve user documentation, runnable examples, and MCP setup recipes. Check
  commands and schemas against the current CLI and MCP tool definitions.
- Improve cross-platform CI reliability and test-server portability.
- Improve benchmark and soak report readability without changing settle
  conditions or tree-compression behavior.

Shared browser recovery, the settle loop, compressor semantics, and release
performance gates are architecture-sensitive. Please open an issue before
making broad changes in those areas. See
[contribution requirements](https://github.com/nhrbuilds/flashbrowse/blob/main/CONTRIBUTING.md)
for test and report expectations.

## Benchmark summary

The repository records historical sequential comparisons, earlier development
soaks, and corrected-source reliability evidence. The runs use different
conditions and are not a matched comparison between every pair of releases. Do
not interpret them as proof that every workload improved.

| Measurement | Recorded result |
|---|---:|
| Earlier warm agent loop, flashbrowse p50 | 524 ms |
| v1.4.0 cold open p95 change | 1,285.7 ms to 908.0 ms, -29.4% |
| v1.4.0 warm open p95 change | 522.8 ms to 435.2 ms, -16.8% |
| v1.4.0 warm action p95 change | 445.2 ms to 63.3 ms, -85.8% |
| v1.5.0 development 45-minute soak | 7,522 calls, 0 errors, leak gate passed |
| Withdrawn v1.6.0 build, 60-minute soak | 10,131 calls, 0 errors, drift 1.049x, leak gate passed |
| Withdrawn v1.6.0 build, 10-minute soak | 1,753 calls, 0 errors, drift 0.975x, leak gate passed |
| v1.6.0 earlier build, 5-minute smoke | 866 calls, 0 errors, drift 1.000x, leak gate passed |
| v1.6.0 earlier build, 30-minute soak | 5,197 calls, 0 errors, drift 0.951x, leak gate passed |
| Corrected v1.6.0 local 30-minute soak on Linux ([report](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-corrected-30min.json)) | 5,249 calls, 0 errors, drift 0.971x, flashbrowse RSS 9,952 to 9,944 kB |
| v1.6.0 warm open, 15 pages x 30 opens | p50 487 ms, 0 errors, no unstable pages |
| v1.6.0 fidelity, fixture and `example.com` | 0 missing text, 93.2% / 90.4% tree reduction |
| v1.7.0 Chrome 30-minute `v15` soak ([report](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.7.0-chrome.json)) | 5,503 calls, 0 errors, drift 1.000x, leak gate passed |
| v1.7.0 Firefox 30-minute `v15` soak ([report](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.7.0-firefox.json)) | 8,124 calls, 0 errors, drift 0.918x, leak gate passed |

Except for the two v1.7.0 rows above and the corrected-source run described
below, these are historical observations associated with v1.6.0 builds. The
soak reports named `final` are
associated with the published build that was later withdrawn; the `pre-fontfix`
reports describe earlier measurements. The soak JSON does not record source
revisions or binary checksums, so filenames cannot prove the exact executable
behind each result. None of those historical runs measures the corrected
source. The run notes identify sequential soaks against a local fixture and
`example.com` on Chrome 147, with `0` browser processes left at exit. The JSON
reports do not include host or browser-version metadata. The 60-minute run did
`10,131` calls at `2.813 calls/s`; first-tenth `p50` was `41 ms` and last-tenth
`p50` was `43 ms`. It held steady-state flashbrowse RSS at `1.005x` of baseline
(`+68 kB`) with a trend of `+108 kB/h` at `r2 0.047` over an `885 s` window,
well inside the `22,644 kB` failure threshold. Reports:
[withdrawn-build 60-minute soak](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-final-60min.json),
[withdrawn-build 10-minute soak](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-final-10min.json),
[earlier build 30-minute soak](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-pre-fontfix-30min.json),
[earlier build 5-minute smoke](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-pre-fontfix-smoke.json),
[warm open](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/settle-v1.6.0.json),
and
[fidelity](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/fidelity-v1.6.0.json).
The warm-open run did 450 sequential opens over the 15 fixtures with 0 errors and
a byte-identical tree hash on every page.

The corrected-source local 30-minute soak ([report](https://github.com/nhrbuilds/flashbrowse/blob/main/eval/results/soak-v1.6.0-corrected-30min.json))
ran for 1,810 seconds and completed 200 iterations with 5,249 calls, 0 errors,
p50 35 ms, p95 1,387 ms, max 5,337 ms, and drift 0.971x. The flashbrowse
steady-state RSS check passed at 9,952 to 9,944 kB. This is Linux reliability
evidence from a loaded desktop, not an idle-machine benchmark. The `v15` suite
uses its internally hosted fixture and does not exercise the report's default
URL list; the report `urls` field records those defaults, not the pages used.
The report's `chrome_processes_end=1` value matched launcher shell arguments;
an independent process scan and post-soak `flashbrowse doctor` both found zero
browser processes. See the benchmark report for suite coverage and environment
details.

Corrected-source local verification on 2026-11-29 passed 256 workspace tests,
with 0 failures and 1 intentionally ignored CDP documentation example. The
strict run used managed Chrome on Linux and had no environment skip lines.
Formatting and Clippy also passed. This local test result does not establish
native macOS and Windows CI results; the corrected-source soak is recorded
separately above.

The v1.6.1 fixes add 18 tests. For `select`: 5 core, 2 MCP end-to-end, 1 CLI
end-to-end, 4 CDP argument-shape tests in
`flashbrowse-cdp/src/protocol/runtime.rs`, and 1 wire-name spec lock in
`flashbrowse-cdp/src/protocol/wire_names.rs` that asserts the
`Runtime.callFunctionOn` `arguments` list holds `CallArgument` objects. For the
duplicate-`nodeId` fix: 4 compressor tests, one of which is the guard that a
duplicate between nodes that can render still falls back. For the flat/nested
`dump` fix: 1 CLI test. The workspace suite stood at 274 tests at that point,
with 0 failures and 0 dependency skips under `FLASHBROWSE_REQUIRE_TEST_DEPS=1`. The
`select` tests assert the value the action reports, or read the option's value
back from the page, because a successful exit code is not proof the option
changed; every new test fails against the code it fixes.

The workspace suite stands at 392 tests, with 0 failures and 1 intentionally
ignored CDP documentation example, under `FLASHBROWSE_REQUIRE_TEST_DEPS=1` and
`FLASHBROWSE_REQUIRE_FIREFOX=1` so no browser suite can silently skip. The
v1.7.0 work contributes: set-of-marks geometry and compositing (12 unit, 8 Chrome
integration, 1 Firefox, 1 MCP end-to-end), framework combobox `select` (12
Chrome integration, 2 Firefox), transport fault injection (4), page-level fault
injection (3), isolated context cleanup and its verification branches (6), 5 MCP
deadline and override tests, 1 `select_tab` context-ownership regression test, 1
key-event test, and a sustained marks-and-select feature soak (1 Chrome, 1
Firefox). Six tests were added after that count: a browser-level contenteditable
guard (1), a `bench` smoke test (1), cross-origin in-process iframe `select` and
`click` (2), and the two locked limitations, closed shadow root and
out-of-process frame (2). The remainder over the 274-test v1.6.0 baseline is the
Firefox BiDi engine suites. Formatting and Clippy pass, and `cd eval && npm test`
passes 31 of 31.

### Firefox BiDi measurements

The earlier numeric Chrome versus Firefox comparison has been withdrawn
because its per-engine result artifacts and exact binary provenance were not
retained. The paired v1.7.0 runs described in
[docs/benchmarks.md](docs/benchmarks.md) do retain per-engine reports and
binary provenance, but they are reliability evidence from a loaded desktop, so
no performance, memory, or live-site accuracy comparison is claimed from them.
The soak report's browser RSS and process count are argv-based, informational
measurements; the orphan-process count does not fail the run.

## Contributing

Pull requests must include the requested test results, a 30-minute sequential
soak for code changes, machine details, and a comparison with the latest
release. Read [CONTRIBUTING.md](https://github.com/nhrbuilds/flashbrowse/blob/main/CONTRIBUTING.md)
before opening a pull request.

## License

Apache-2.0. See [LICENSE](https://github.com/nhrbuilds/flashbrowse/blob/main/LICENSE).
