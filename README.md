<p align="center">
  <img src="https://raw.githubusercontent.com/nhrbuilds/flashbrowse/main/assets/icon.png" alt="flashbrowse icon" width="128" height="128">
</p>

# flashbrowse

A single-binary browser controller and token-compression engine for LLM agents,
written in Rust.

- Uses Chrome through the Chrome DevTools Protocol, with POSIX pipe transport
  where supported and WebSocket transport for attachment and persistent
  sessions.
- Compresses the accessibility tree into an action-oriented text view while
  preserving visible content and document order.
- Provides a native MCP stdio server for Claude Code, Cursor, Codex, and other
  MCP clients.
- Runs without Python, Node, or JVM dependencies. Chrome is a separate system
  dependency: `flashbrowse setup` downloads a managed Chrome for Testing build,
  or point flashbrowse at a Chrome you already have.

Stealth helps with basic bot checks, but does not hide canvas, audio, or TLS
fingerprints. `select` matches an option's text or value. Markdown extraction
is lightweight and does not replace a full article parser.

Firefox support is not production-ready. The `flashbrowse-bidi` crate contains
Firefox discovery and launch groundwork; active browser sessions still use
Chrome. See the [roadmap](https://github.com/nhrbuilds/flashbrowse/blob/main/README.md#roadmap-for-170)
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

On Linux, `flashbrowse setup` downloads a browser binary but installs no system
packages. Chrome needs its own shared libraries, and the section below lists
them. macOS and Windows need nothing extra for the browser.

Or install from this repository with Cargo:

```sh
cargo install --locked --git https://github.com/nhrbuilds/flashbrowse flashbrowse-cli
```

flashbrowse is not published on crates.io, npm, or Homebrew.

See the [usage guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/usage.md)
for CLI commands, browser profiles, contexts, files, dialogs, and MCP setup.

## Requirements and platform support

These are runtime requirements for the prebuilt `flashbrowse` binaries, not the
development setup for this repository.

- **Native release targets:** Linux x86_64 and aarch64 with glibc 2.39 or newer,
  macOS x86_64 and arm64, and Windows x86_64. The glibc requirement applies only
  to Linux.
- **Browser:** Chrome or Chromium, or the managed Chrome for Testing build from
  `flashbrowse setup`. The benchmarks and soaks in this repository were recorded
  against Chrome 147. Firefox is not production-ready: the `flashbrowse-bidi`
  crate holds discovery and launch groundwork only, so active sessions run on
  Chrome.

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
| `flashbrowse-bidi` | Firefox discovery and launch groundwork |
| `flashbrowse-core` | Browser session, actions, tree compression, policies, and observability |
| `flashbrowse-mcp` | MCP framing, request recovery, and tool handlers |
| `flashbrowse-cli` | CLI commands and persistent session files |

See the [architecture guide](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/architecture.md)
for module responsibilities and change entry points.

## Roadmap for 1.7.0

Working plan, not a release promise.

### Maintainer focus

- **Firefox through BiDi:** continue from discovery and launch groundwork
  toward browser sessions and accessibility-tree support. Chrome remains the
  production backend until tree and action behavior has passing coverage.
- **Candidates to pull forward (higher user value than Firefox):** set-of-marks
  screenshots (`browser_screenshot --marks`) so vision models can act, and
  `select` support for framework comboboxes that are not native `<select>`
  (native `<select>` works as of 1.6.1). These close documented limitations and
  are smaller than the BiDi driver.
- **Recovery and performance gates:** extend fault-injection and context
  cleanup coverage. Keep sequential p95 comparisons reproducible before
  changing shared session or transport behavior.

### Good contributor areas

- Add small HTML fixtures and focused regression coverage for dialogs, popups,
  file transfer, storage isolation, shadow roots, and form interactions.
- Improve user documentation, runnable examples, and MCP setup recipes. Check
  commands and schemas against the current CLI and MCP tool definitions.
- Improve cross-platform CI reliability and test-server portability.
- Improve benchmark and soak report readability without changing settle
  conditions or tree-compression behavior.

The maintainer is reserving the Firefox BiDi driver, CDP transport, core
`BrowserSession` recovery, settle loop, compressor semantics, and p95 gates.
Please open an issue before making broad changes in those areas. See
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

Except for the corrected-source run described below, these are historical
observations associated with v1.6.0 builds. The soak reports named `final` are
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
`dump` fix: 1 CLI test. The workspace suite now stands at 274 tests, still with
0 failures and 0 dependency skips under `FLASHBROWSE_REQUIRE_TEST_DEPS=1`. The
`select` tests assert the value the action reports, or read the option's value
back from the page, because a successful exit code is not proof the option
changed; every new test fails against the code it fixes.

Details, methods, limitations, and soak records are in the
[benchmark report](https://github.com/nhrbuilds/flashbrowse/blob/main/docs/benchmarks.md).
Accuracy and task-evaluation limits are in
[EVAL.md](https://github.com/nhrbuilds/flashbrowse/blob/main/EVAL.md).

## Contributing

Pull requests must include the requested test results, a 30-minute sequential
soak for code changes, machine details, and a comparison with the latest
release. Read [CONTRIBUTING.md](https://github.com/nhrbuilds/flashbrowse/blob/main/CONTRIBUTING.md)
before opening a pull request.

## License

Apache-2.0. See [LICENSE](https://github.com/nhrbuilds/flashbrowse/blob/main/LICENSE).
