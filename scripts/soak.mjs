#!/usr/bin/env node
/**
 * Flashbrowse soak test.
 *
 * Drives a long-running MCP stdio session against a mix of local and real
 * pages, then reports:
 *   - throughput (tools/second) over time
 *   - latency drift (p50 of the first tenth vs the last tenth)
 *   - error rate per tool
 *   - process health: RSS growth of the browser and the flashbrowse process,
 *     plus a count of orphaned Chrome processes
 *
 * Usage:
 *   node scripts/soak.mjs --minutes 90 --url http://localhost:8099/ --url https://example.com
 *
 * Flags:
 *   --minutes <n>     how long to soak (default 60)
 *   --url <u>         a URL to include; repeatable
 *   --interval <ms>   pause between iterations (default 250)
 *   --screenshot <n>  include a screenshot tool call every N iterations
 *   --out <file>      write the JSON report here (default: soak-report.json)
 *   --bin <path>      flashbrowse binary (default: target/release/flashbrowse)
 *   --check-report <file>
 *                     re-run the exit gates on a saved report, no browser
 *
 * The soak is intentionally SEQUENTIAL: one tool call at a time, one page at
 * a time. Running tools in parallel would measure the machine, not the tool.
 *
 * Exit codes:
 *   - non-zero if error rate > 5%
 *   - non-zero if latency drift (last-tenth p50 / first-tenth p50) > 1.2x
 *   - non-zero if flashbrowse steady-state RSS grew > 50% AND > 8 MiB after
 *     the warm-up window (see memoryGate; a cold process is not a leak)
 */

import { execFileSync, execSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// ---------------------------------------------------------------- constants

// Node is argv[0], this script is argv[1], flags start at argv[2].
const ARGV_SCRIPT_INDEX = 2;
// A flag and its value occupy two argv slots.
const FLAG_VALUE_STEP = 2;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
const SECONDS_PER_HOUR = 3600;

const DEFAULT_MINUTES = 60;
const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_SCREENSHOT_EVERY = 20;
const DEFAULT_ACTION_ID = 1;
const DEFAULT_URL = "https://example.com";
const MCP_TIMEOUT_SEC = 180;
const MCP_TIMEOUT_MS = MCP_TIMEOUT_SEC * MS_PER_SECOND;
const KILL_GRACE_MS = 5000;
const PROGRESS_EVERY_MS = 30_000;
const PROGRESS_TIMER_MS = 5000;

const TOKENS_PER_CHAR = 4;
const ERROR_TEXT_MAX = 200;
const ERRORS_REPORT_MAX = 100;
const DRIFT_TENTH = 10;
const PARITY_MODULUS = 2;
const FIT_MIN_POINTS = 3;
const JSON_INDENT = 2;

const RATIO_DECIMALS = 3;
const MINUTES_DECIMALS = 1;
const PERCENT_DECIMALS = 2;
const PERCENT = 100;

const P50 = 0.5;
const P95 = 0.95;
const ERROR_RATE_LIMIT = 0.05;
const DRIFT_LIMIT = 1.2;
const MEMORY_RATIO_LIMIT = 1.5;
const MEMORY_GROWTH_FLOOR_KB = 8192;
const TREND_R2_MIN = 0.8;
const WARMUP_MAX_SEC = 60;
const WARMUP_MIN_SEC = 5;
const WARMUP_FRACTION = 0.2;
const WINDOW_MIN_SEC = 10;
const WINDOW_SLICES = 4;

const EXIT_OK = 0;
const EXIT_GATE_FAILED = 1;
const EXIT_USAGE = 2;

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
  const args = {
    bin: "target/release/flashbrowse",
    checkReport: null,
    interval: DEFAULT_INTERVAL_MS,
    minutes: DEFAULT_MINUTES,
    out: "soak-report.json",
    screenshotEvery: DEFAULT_SCREENSHOT_EVERY,
    urls: [],
  };
  let index = ARGV_SCRIPT_INDEX;
  while (index < argv.length) {
    index = parseFlag(args, argv, index);
  }
  if (args.urls.length === 0) {
    args.urls.push(DEFAULT_URL);
  }
  return args;
}

function parseFlag(args, argv, index) {
  const flag = argv[index];
  const value = argv[index + 1];
  switch (flag) {
    case "--bin":
      args.bin = value;
      return index + FLAG_VALUE_STEP;
    case "--check-report":
      args.checkReport = value;
      return index + FLAG_VALUE_STEP;
    case "--interval":
      args.interval = Number(value);
      return index + FLAG_VALUE_STEP;
    case "--minutes":
      args.minutes = Number(value);
      return index + FLAG_VALUE_STEP;
    case "--out":
      args.out = value;
      return index + FLAG_VALUE_STEP;
    case "--screenshot":
      args.screenshotEvery = Number(value);
      return index + FLAG_VALUE_STEP;
    case "--url":
      args.urls.push(value);
      return index + FLAG_VALUE_STEP;
    case "--help":
      printHelp();
      process.exit(EXIT_OK);
      return index;
    default:
      logError(`unknown flag: ${flag}`);
      process.exit(EXIT_USAGE);
      return index;
  }
}

function printHelp() {
  const source = readFileSync(new URL(import.meta.url)).toString();
  log(source.split("*/")[0]);
}

// ---------------------------------------------------------------- output

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function log(text) {
  writeLine(process.stdout, text);
}

function logError(text) {
  writeLine(process.stderr, text);
}

function formatDecimal(value, decimals) {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: decimals,
    minimumFractionDigits: decimals,
    useGrouping: false,
  }).format(value);
}

function signPrefix(value) {
  if (value >= 0) {
    return "+";
  }
  return "";
}

function formatSigned(value, unit) {
  return `${signPrefix(value)}${value}${unit}`;
}

function gateLabel(failed) {
  if (failed) {
    return " FAIL";
  }
  return " ok";
}

function exitCodeForGate(gate) {
  if (gate.errorFail || gate.driftFail || gate.memoryFail) {
    return EXIT_GATE_FAILED;
  }
  return EXIT_OK;
}

// ---------------------------------------------------------------- main

const args = parseArgs(process.argv);

/*
 * Re-gate a saved report without spawning anything. Useful when the gate
 * logic changes and old runs have to be re-judged from the same evidence.
 */
if (args.checkReport) {
  const path = resolve(args.checkReport);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const gate = evaluateGates({
    driftRatio: saved.drift?.drift_ratio,
    durationSec: saved.durationSec,
    errorCount: saved.errorCount,
    timeline: saved.timeline,
    toolCalls: saved.toolCalls,
  });
  const memory = gate.memory;
  log(`re-checking ${path}`);
  log(
    `error rate    ${saved.errorCount ?? 0}/${saved.toolCalls ?? 0}` +
      gateLabel(gate.errorFail)
  );
  log(`latency drift ${saved.drift?.drift_ratio}x${gateLabel(gate.driftFail)}`);
  log(
    `memory steady ${memory.baseline_kb}kB -> ${memory.end_kb}kB ` +
      `(${memory.ratio}x, ${formatSigned(memory.growth_kb, "kB")}; ` +
      `trend ${formatSigned(memory.slope_kb_per_hour, "kB/h")} ` +
      `r2 ${memory.trend_r2}, cold ${memory.cold_start_kb}kB, ` +
      `${memory.warmup_sec}s warm-up)${gateLabel(gate.memoryFail)}`
  );
  process.exit(exitCodeForGate(gate));
}

const BIN = resolve(args.bin);
if (!existsSync(BIN)) {
  logError(`flashbrowse binary not found: ${BIN}`);
  logError("build it first: cargo build --release");
  process.exit(EXIT_USAGE);
}

// ---------------------------------------------------------------- MCP client

class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.on("data", (data) => {
      if (process.env.SOAK_VERBOSE) {
        process.stderr.write(`[fb] ${data}`);
      }
    });
  }

  #handleLine(line) {
    if (!line) {
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined || !this.pending.has(message.id)) {
      return;
    }
    const request = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) {
      request.reject(new Error(message.error.message || "mcp error"));
      return;
    }
    request.resolve(message.result);
  }

  #onData(chunk) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      this.#handleLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  request(method, params) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, jsonrpc: "2.0", method, params };
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(
          new Error(`timeout after ${MCP_TIMEOUT_SEC}s: ${method}`)
        );
      }, MCP_TIMEOUT_MS);
      this.pending.set(id, {
        reject: (error) => {
          clearTimeout(timer);
          rejectRequest(error);
        },
        resolve: (value) => {
          clearTimeout(timer);
          resolveRequest(value);
        },
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    const payload = { jsonrpc: "2.0", method, params };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }
}

function textOf(result) {
  if (!result || !Array.isArray(result.content)) {
    return "";
  }
  return result.content
    .filter((content) => content.type === "text")
    .map((content) => content.text)
    .join("\n");
}

// ---------------------------------------------------------------- monitoring

function execPowerShell(command) {
  return execFileSync("powershell.exe", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function rssKb(pid) {
  try {
    if (process.platform === "win32") {
      const command =
        "$p = Get-Process -Id " +
        String(pid) +
        " -ErrorAction SilentlyContinue; if ($p) { [math]::Round($p.WorkingSet64 / 1KB) }";
      const out = execPowerShell(command);
      return Number(out) || 0;
    }
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = status.match(/VmRSS:\s+(\d+)\s+kB/);
    if (!match) {
      return 0;
    }
    return Number(match[1]);
  } catch {
    return 0;
  }
}

function chromeCount() {
  try {
    if (process.platform === "win32") {
      const out = execPowerShell(
        "@(Get-CimInstance Win32_Process -Filter \"Name like 'chrome%'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*flashbrowse-*' }).Count"
      );
      return Number(out) || 0;
    }
    const output = execSync("ps -eo args 2>/dev/null || true", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output
      .split("\n")
      .filter(
        (line) => line.includes("chrome") && line.includes("flashbrowse-")
      ).length;
  } catch {
    return 0;
  }
}

function chromeRssKbWindows() {
  const out = execPowerShell(
    "$ps = Get-CimInstance Win32_Process -Filter \"Name like 'chrome%'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*flashbrowse-*' }; if ($ps) { [math]::Round((($ps | Measure-Object WorkingSetSize -Sum).Sum) / 1KB) } else { 0 }"
  );
  return Number(out) || 0;
}

function chromeRssKbUnix() {
  const output = execSync("ps -eo pid,rss,args 2>/dev/null || true", {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  let total = 0;
  for (const line of output.split("\n")) {
    if (line.includes("chrome") && line.includes("flashbrowse-")) {
      const parts = line.trim().split(/\s+/);
      total += Number(parts[1]) || 0;
    }
  }
  return total;
}

function chromeRssKb() {
  try {
    if (process.platform === "win32") {
      return chromeRssKbWindows();
    }
    return chromeRssKbUnix();
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- helpers

function percentile(sorted, fraction) {
  if (!sorted.length) {
    return 0;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.floor(sorted.length * fraction)
  );
  return sorted[index];
}

function summarize(samples) {
  if (!samples.length) {
    return { n: 0 };
  }
  const durations = samples
    .map((sample) => sample.ms)
    .sort((left, right) => left - right);
  const tokens = samples
    .map((sample) => sample.tokens)
    .sort((left, right) => left - right);
  return {
    errors: samples.filter((sample) => !sample.ok).length,
    max_ms: durations[durations.length - 1] ?? 0,
    n: samples.length,
    p50_ms: percentile(durations, P50),
    p50_tokens: percentile(tokens, P50),
    p95_ms: percentile(durations, P95),
    total_tokens: tokens.reduce((sum, value) => sum + value, 0),
  };
}

// ---------------------------------------------------------------- leak gate

function median(values) {
  if (!values.length) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const midpoint = Math.floor(sorted.length / PARITY_MODULUS);
  if (sorted.length % PARITY_MODULUS === 1) {
    return sorted[midpoint];
  }
  return Math.round((sorted[midpoint - 1] + sorted[midpoint]) / PARITY_MODULUS);
}

function linearFit(points) {
  const count = points.length;
  if (count < FIT_MIN_POINTS) {
    return { r2: 0, slope_kb_per_sec: 0 };
  }
  const meanTime = points.reduce((sum, point) => sum + point.t, 0) / count;
  const meanRss = points.reduce((sum, point) => sum + point.rssFb, 0) / count;
  let covariance = 0;
  let timeVariance = 0;
  let rssVariance = 0;
  for (const point of points) {
    const deltaTime = point.t - meanTime;
    const deltaRss = point.rssFb - meanRss;
    covariance += deltaTime * deltaRss;
    timeVariance += deltaTime * deltaTime;
    rssVariance += deltaRss * deltaRss;
  }
  if (timeVariance === 0 || rssVariance === 0) {
    return { r2: 0, slope_kb_per_sec: 0 };
  }
  return {
    r2: (covariance * covariance) / (timeVariance * rssVariance),
    slope_kb_per_sec: covariance / timeVariance,
  };
}

/**
 * Leak gate.
 *
 * RSS is not flat from iteration one. The first CDP frames, the action map and
 * the JSON buffers fault in heap pages, so a cold process climbs for the first
 * ~30 s and then plateaus. Comparing timeline[0] against the last sample
 * therefore measures that warm-up, and a short run looks like a leak while a
 * long run amortizes it away. That is exactly what happened to the 5 minute CI
 * soak: RSS went 11.3 MB -> 18.3 MB in the first 30 s, then held ~17.9 MB for
 * the remaining 4.5 minutes, and the gate failed on the warm-up.
 *
 * Everything below is measured after the warm-up window, so the baseline is a
 * steady-state process, not a cold one. Two independent signals fail the gate:
 *
 *   ratio:  end median > 1.5x baseline median AND growth > 8 MiB. Catches a
 *           process that doubles. The absolute floor keeps 1.5x of a ~11 MB
 *           baseline (which is allocator noise between windows) from tripping.
 *
 *   trend:  a least-squares line through the steady-state samples with R2 >=
 *           0.8 whose slope, projected one more hour, would push RSS past
 *           1.5x of the baseline. A 5 minute run cannot see a slow leak as a
 *           ratio: a leak adding 5.4 MB in 4 minutes is only 1.35x by the end,
 *           yet it is ~500 MB/h and must fail. R2 guards against a one-time
 *           step (a cache filling, then holding) being read as a leak, and
 *           0.8 is safe by construction: the R2 of a pure two-level step is
 *           3p(1-p), which peaks at 0.75 when the step sits at the midpoint.
 *           Do not lower it below 0.75.
 *
 * `cold_start_kb` is reported for context. It is not a gate.
 */
function emptyMemoryGate() {
  return {
    baseline_kb: 0,
    cold_start_kb: 0,
    end_kb: 0,
    evaluated: false,
    growth_kb: 0,
    ok: true,
    projected_kb_1h: 0,
    ratio: null,
    ratio_fail: false,
    slope_kb_per_hour: 0,
    trend_fail: false,
    trend_r2: 0,
    warmup_sec: 0,
    window_sec: 0,
  };
}

function windowSizes(durationSec) {
  const warmupSec = Math.min(
    WARMUP_MAX_SEC,
    Math.max(WARMUP_MIN_SEC, Math.round(durationSec * WARMUP_FRACTION))
  );
  const windowSec = Math.max(
    WINDOW_MIN_SEC,
    Math.round((durationSec - warmupSec) / WINDOW_SLICES)
  );
  return { warmupSec, windowSec };
}

function orPoints(candidate, fallback) {
  if (candidate.length) {
    return candidate;
  }
  return fallback;
}

function steadyWindow(points, durationSec) {
  const { warmupSec, windowSec } = windowSizes(durationSec);
  const steady = points.filter((point) => point.t >= warmupSec);
  const baselinePoints = steady.filter(
    (point) => point.t < warmupSec + windowSec
  );
  const endPoints = points.filter(
    (point) => point.t >= durationSec - windowSec
  );
  const baselinePool = orPoints(baselinePoints, steady);
  const baselineSource = orPoints(baselinePool, points);
  const baselineKb = median(baselineSource.map((point) => point.rssFb));
  const endKb = median(orPoints(endPoints, points).map((point) => point.rssFb));
  return { baselineKb, endKb, steady, warmupSec, windowSec };
}

function memoryGate(timeline, durationSec) {
  const points = (timeline ?? []).filter((point) => point && point.rssFb > 0);
  if (points.length === 0) {
    return emptyMemoryGate();
  }
  const { baselineKb, endKb, steady, warmupSec, windowSec } = steadyWindow(
    points,
    durationSec
  );
  const growthKb = endKb - baselineKb;
  let ratio = null;
  if (baselineKb > 0) {
    ratio = Number(formatDecimal(endKb / baselineKb, RATIO_DECIMALS));
  }
  const fit = linearFit(orPoints(steady, points));
  const slopePerHour = Math.round(fit.slope_kb_per_sec * SECONDS_PER_HOUR);
  const projectedKb = Math.round(
    endKb + fit.slope_kb_per_sec * SECONDS_PER_HOUR
  );
  const ratioFail =
    ratio != null &&
    ratio > MEMORY_RATIO_LIMIT &&
    growthKb > MEMORY_GROWTH_FLOOR_KB;
  const trendFail =
    fit.r2 >= TREND_R2_MIN &&
    fit.slope_kb_per_sec > 0 &&
    baselineKb > 0 &&
    projectedKb > baselineKb * MEMORY_RATIO_LIMIT;
  return {
    baseline_kb: baselineKb,
    cold_start_kb: points[0].rssFb,
    end_kb: endKb,
    evaluated: true,
    growth_kb: growthKb,
    ok: !(ratioFail || trendFail),
    projected_kb_1h: projectedKb,
    ratio,
    ratio_fail: ratioFail,
    slope_kb_per_hour: slopePerHour,
    trend_fail: trendFail,
    trend_r2: Number(formatDecimal(fit.r2, RATIO_DECIMALS)),
    warmup_sec: warmupSec,
    window_sec: windowSec,
  };
}

function evaluateGates({
  driftRatio,
  durationSec,
  errorCount,
  timeline,
  toolCalls,
}) {
  const memory = memoryGate(timeline, durationSec);
  return {
    driftFail: driftRatio != null && driftRatio > DRIFT_LIMIT,
    errorFail: (errorCount ?? 0) > (toolCalls ?? 0) * ERROR_RATE_LIMIT,
    memory,
    memoryFail: !memory.ok,
  };
}

// ---------------------------------------------------------------- soak run

const child = spawn(BIN, ["mcp", "--log-format", "json"], {
  stdio: ["pipe", "pipe", "pipe"],
});
const client = new McpClient(child);

const samples = [];
const perTool = new Map();
const timeline = [];
const errors = [];

let iteration = 0;
const startedAt = Date.now();
const deadline = startedAt + args.minutes * MS_PER_MINUTE;

// Progress printer (one line every 30 s).
let lastPrint = 0;

function progress() {
  const now = Date.now();
  if (now - lastPrint < PROGRESS_EVERY_MS) {
    return;
  }
  lastPrint = now;
  const elapsedMin = formatDecimal(
    (now - startedAt) / MS_PER_MINUTE,
    MINUTES_DECIMALS
  );
  const summary = summarize(samples);
  const chrome = chromeCount();
  log(
    `[soak ${elapsedMin}m] iters=${iteration} tools=${samples.length} ` +
      `err=${summary.errors ?? 0} p50=${summary.p50_ms ?? 0}ms ` +
      `p95=${summary.p95_ms ?? 0}ms tokens=${summary.total_tokens ?? 0} ` +
      `chrome_procs=${chrome} rss_fb=${rssKb(child.pid)}kB ` +
      `rss_chrome=${chromeRssKb()}kB`
  );
}

const progressTimer = setInterval(progress, PROGRESS_TIMER_MS);

// Wait for the server to be ready.
const init = await client.request("initialize", {
  capabilities: {},
  clientInfo: { name: "soak", version: "1.0.0" },
  protocolVersion: "2025-06-18",
});
client.notify("notifications/initialized", {});

log(
  `soak starting: ${args.minutes} min, ${args.urls.length} url(s), ` +
    `interval ${args.interval}ms, pid ${child.pid}`
);
const initInfo = JSON.stringify(init?.serverInfo ?? {});
log(`initialize -> ${initInfo}`);

// Action inventory for the current tree.
function actionIds(tree) {
  const ids = [];
  for (const line of tree.split("\n")) {
    const match = line.match(/^\s*\[(\d+)\]/);
    if (match) {
      ids.push(Number(match[1]));
    }
  }
  return ids;
}

function firstActionId(ids, fallback) {
  if (ids.length) {
    return ids[0];
  }
  return fallback;
}

async function timed(tool, toolArgs) {
  const started = Date.now();
  let ok = true;
  let tokens = 0;
  let errorText = null;
  let text = "";
  try {
    const result = await client.request("tools/call", {
      arguments: toolArgs,
      name: tool,
    });
    text = textOf(result);
    tokens = Math.ceil(text.length / TOKENS_PER_CHAR);
    if (result && result.isError) {
      ok = false;
      errorText = text.slice(0, ERROR_TEXT_MAX);
    }
  } catch (error) {
    ok = false;
    errorText = String(error).slice(0, ERROR_TEXT_MAX);
  }
  const sample = {
    at: Date.now(),
    err: errorText,
    ms: Date.now() - started,
    ok,
    tokens,
    tool,
  };
  samples.push(sample);
  const bucket = perTool.get(tool) ?? [];
  bucket.push(sample);
  perTool.set(tool, bucket);
  if (!ok) {
    errors.push({ err: errorText, iteration, tool });
    logError(`[soak] iteration ${iteration} ${tool} FAILED: ${errorText}`);
  }
  /*
   * The payload text is returned but NOT kept in the sample: the report
   * stays small and the timeline stays readable.
   */
  return { ...sample, text };
}

let currentUrlIndex = 0;

while (Date.now() < deadline) {
  iteration += 1;
  const url = args.urls[currentUrlIndex % args.urls.length];
  currentUrlIndex += 1;

  const open = await timed("browser_open", { url });
  progress();

  const tree = open.text ?? "";
  const ids = actionIds(tree);

  // Exercise a rotating subset of tools against whatever the page offers.
  await timed("browser_act", {
    action: "scroll",
    action_id: firstActionId(ids, DEFAULT_ACTION_ID),
    value: "down",
  });

  if (ids.length > 1) {
    await timed("browser_act", {
      action: "hover",
      action_id: ids[1],
    });
  }

  await timed("browser_extract_markdown", {});

  if (iteration % args.screenshotEvery === 0) {
    await timed("browser_screenshot", { full_page: false });
  }

  progress();

  if (args.interval > 0) {
    await new Promise((resolveDelay) =>
      setTimeout(resolveDelay, args.interval)
    );
  }

  const now = Date.now();
  timeline.push({
    chrome: chromeCount(),
    iteration,
    rssChrome: chromeRssKb(),
    rssFb: rssKb(child.pid),
    samples: samples.length,
    t: Math.round((now - startedAt) / MS_PER_SECOND),
  });
}

clearInterval(progressTimer);
log("soak window elapsed; shutting the MCP server down...");
child.stdin.end();
await new Promise((resolveExit) => {
  child.on("exit", resolveExit);
  setTimeout(() => {
    child.kill("SIGTERM");
    resolveExit();
  }, KILL_GRACE_MS);
});

// ---------------------------------------------------------------- report

const tenth = Math.max(1, Math.floor(samples.length / DRIFT_TENTH));
const firstTenth = summarize(samples.slice(0, tenth));
const lastTenth = summarize(samples.slice(-tenth));
const durationSec = (Date.now() - startedAt) / MS_PER_SECOND;

let driftRatio = null;
if (firstTenth.p50_ms > 0) {
  driftRatio = Number(
    formatDecimal(lastTenth.p50_ms / firstTenth.p50_ms, RATIO_DECIMALS)
  );
}

const report = {
  drift: {
    drift_ratio: driftRatio,
    first_tenth_p50_ms: firstTenth.p50_ms,
    first_tenth_p95_ms: firstTenth.p95_ms,
    last_tenth_p50_ms: lastTenth.p50_ms,
    last_tenth_p95_ms: lastTenth.p95_ms,
  },
  durationSec: Math.round(durationSec),
  errorCount: errors.length,
  errors: errors.slice(0, ERRORS_REPORT_MAX),
  iterations: iteration,
  memory: {
    chrome_processes_end: chromeCount(),
    leak_gate: null,
    rss_chrome_end_kb: timeline.at(-1)?.rssChrome ?? 0,
    rss_chrome_start_kb: timeline[0]?.rssChrome ?? 0,
    rss_flashbrowse_end_kb: timeline.at(-1)?.rssFb ?? 0,
    rss_flashbrowse_start_kb: timeline[0]?.rssFb ?? 0,
  },
  minutes: Number(args.minutes),
  overall: summarize(samples),
  perTool: Object.fromEntries(
    [...perTool.entries()].map(([toolName, toolSamples]) => [
      toolName,
      summarize(toolSamples),
    ])
  ),
  startedAt: new Date(startedAt).toISOString(),
  throughput_per_sec: Number(
    formatDecimal(samples.length / durationSec, RATIO_DECIMALS)
  ),
  timeline,
  toolCalls: samples.length,
  urls: args.urls,
};

const gate = evaluateGates({
  driftRatio,
  durationSec,
  errorCount: errors.length,
  timeline,
  toolCalls: samples.length,
});
report.memory.leak_gate = gate.memory;

writeFileSync(resolve(args.out), JSON.stringify(report, null, JSON_INDENT));

log("\n===== SOAK REPORT =====");
log(
  `duration          ${report.durationSec}s ` +
    `(${report.iterations} iterations)`
);
log(`tool calls        ${report.toolCalls} (${report.throughput_per_sec}/s)`);
const errorPercent = formatDecimal(
  (report.errorCount / Math.max(1, report.toolCalls)) * PERCENT,
  PERCENT_DECIMALS
);
log(`error rate        ${report.errorCount} (${errorPercent}%)`);
log(
  `latency p50/p95   ${report.overall.p50_ms}ms / ` +
    `${report.overall.p95_ms}ms  max ${report.overall.max_ms}ms`
);
log(
  `latency drift     first-tenth p50 ${report.drift.first_tenth_p50_ms}ms -> ` +
    `last-tenth p50 ${report.drift.last_tenth_p50_ms}ms ` +
    `(${report.drift.drift_ratio}x)`
);
log(`tokens total      ${report.overall.total_tokens}`);
const memory = gate.memory;
log(
  `memory fb         cold ${memory.cold_start_kb}kB | ` +
    `steady ${memory.baseline_kb}kB -> ${memory.end_kb}kB ` +
    `(${memory.ratio}x, ${formatSigned(memory.growth_kb, "kB")}; ` +
    `trend ${formatSigned(memory.slope_kb_per_hour, "kB/h")} ` +
    `r2 ${memory.trend_r2} after ${memory.warmup_sec}s warm-up)`
);
log(
  `memory chrome     ${report.memory.rss_chrome_start_kb}kB -> ` +
    `${report.memory.rss_chrome_end_kb}kB`
);
log(`chrome procs      ${report.memory.chrome_processes_end} at exit`);
log(`report written    ${resolve(args.out)}`);

if (gate.errorFail) {
  logError(`soak FAILED: error rate above ${ERROR_RATE_LIMIT * PERCENT}%`);
}
if (gate.driftFail) {
  logError(
    `soak FAILED: latency drift ${report.drift.drift_ratio}x ` +
      `exceeds ${DRIFT_LIMIT}x`
  );
}
if (gate.memoryFail) {
  let reason =
    `trend ${formatSigned(memory.slope_kb_per_hour, "kB/h")} ` +
    `(r2 ${memory.trend_r2}), projected ${memory.projected_kb_1h}kB ` +
    "after one hour";
  if (memory.ratio_fail) {
    reason = `${memory.ratio}x baseline`;
  }
  logError(
    `soak FAILED: flashbrowse RSS grew from ${memory.baseline_kb}kB to ` +
      `${memory.end_kb}kB after the ${memory.warmup_sec}s warm-up: ${reason}`
  );
}
process.exit(exitCodeForGate(gate));
