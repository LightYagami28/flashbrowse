#!/usr/bin/env node
/**
 * Agent-route eval runner: the frontier model drives flashbrowse as a real agent
 * through MiniMax Code.
 *
 * usage: node run-mcode.mjs [--tasks <dir|file>] [--only <task-id>] [--base <url>]
 *   [--binary <path>] [--out <file>] [--model <provider/model>] [--effort <level>]
 *   [--max-steps <n>] [--timeout <duration>] [--permission <policy>]
 *   [--prompt-mode <mode>] [--mode <mode>] [--repeats <n>]
 *   [--mcp-server-name <name>] [--relay-socket <path>] [--mcode <path>]
 *   [--keep-scratch] [--output-schema] [--dry-run]
 *
 * The runner owns the flashbrowse MCP server and exposes it to the agent through
 * eval/lib/mcode-mcp-bridge.mjs, so the same live session is scored afterwards
 * with eval/lib/success-mcp.js. This is not the harness loop in run.mjs: it is a
 * real agent run, so its numbers are not comparable to the harness arms.
 */

import { execFile, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { classifyFailure } from "./lib/agent.js";
import {
  DEFAULT_EFFORT,
  DEFAULT_MAX_STEPS,
  DEFAULT_MCP_SERVER_NAME,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT,
  FORBIDDEN_AGENT_TOOLS,
  agentSystemPrompt,
  buildMcodeArgs,
  buildTaskPrompt,
  isFlashbrowseToolName,
  parseMcodeStream,
  parseVerdictMessage,
  runMcodeAgent,
  verdictSchema,
} from "./lib/mcode-driver.js";
import { McpRelay } from "./lib/mcp-relay.js";
import { harnessFingerprint } from "./lib/provenance.js";
import { checkSuccessMcp } from "./lib/success-mcp.js";
import { getTaskProvenance, loadValidatedTasks } from "./lib/tasks.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..");

/** Sources that decide this runner's score, relative to the eval directory. */
const RUNNER_FILES = [
  "run-mcode.mjs",
  "lib/mcode-driver.js",
  "lib/mcode-mcp-bridge.mjs",
  "lib/mcp-relay.js",
  "lib/success-mcp.js",
  "lib/tasks.js",
];

function usage() {
  console.log(
    "usage: node run-mcode.mjs [--tasks <dir|file>] [--only <task-id>] [--base <url>] [--binary <path>] [--out <file>] [--model <provider/model>] [--effort <level>] [--max-steps <n>] [--timeout <duration>] [--permission <policy>] [--prompt-mode <mode>] [--mode <mode>] [--repeats <n>] [--mcp-server-name <name>] [--relay-socket <path>] [--mcode <path>] [--keep-scratch] [--output-schema] [--dry-run]",
  );
}

function toPortablePath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return targetPath;
  const rel = path.relative(repoRoot, targetPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel;
  }

  return targetPath;
}

function parseDurationMs(value) {
  const match = /^(\d+)(ms|s|m|h)$/u.exec(String(value).trim());
  if (!match) {
    throw new Error(`invalid duration '${value}' (expected e.g. 30s, 10m, 1h)`);
  }
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2]];

  return Number(match[1]) * unit;
}

function parseArgs(argv) {
  const opts = {
    base: process.env.FLASHBROWSE_FIXTURE_BASE ?? "http://127.0.0.1:8099",
    binary: path.join(repoRoot, "target", "release", "flashbrowse"),
    tasksDir: path.join(__dirname, "tasks", "pilot"),
    out: path.join(__dirname, "results", "run-mcode.json"),
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    maxSteps: null,
    timeout: DEFAULT_TIMEOUT,
    permission: "full",
    promptMode: "work",
    mode: "standard",
    repeats: 1,
    mcpServerName: DEFAULT_MCP_SERVER_NAME,
    relaySocket:
      process.env.FLASHBROWSE_MCP_RELAY_SOCKET ??
      path.join(os.tmpdir(), "flashbrowse-mcode-eval.sock"),
    mcodePath: process.env.MCODE_BIN ?? "mcode",
    keepScratch: false,
    outputSchema: false,
    dryRun: false,
    only: null,
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    }
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`missing value for argument '${a}'`);
      }

      return argv[++i];
    };
    if (a === "--base") opts.base = next();
    else if (a === "--binary") opts.binary = path.resolve(process.cwd(), next());
    else if (a === "--tasks") opts.tasksDir = path.resolve(process.cwd(), next());
    else if (a === "--only") opts.only = next();
    else if (a === "--out") opts.out = path.resolve(process.cwd(), next());
    else if (a === "--model") opts.model = next();
    else if (a === "--effort") opts.effort = next();
    else if (a === "--max-steps") opts.maxSteps = Number(next());
    else if (a === "--timeout") opts.timeout = next();
    else if (a === "--permission") opts.permission = next();
    else if (a === "--prompt-mode") opts.promptMode = next();
    else if (a === "--mode") opts.mode = next();
    else if (a === "--repeats") opts.repeats = Number(next());
    else if (a === "--mcp-server-name") opts.mcpServerName = next();
    else if (a === "--relay-socket") opts.relaySocket = path.resolve(process.cwd(), next());
    else if (a === "--mcode") opts.mcodePath = next();
    else if (a === "--keep-scratch") opts.keepScratch = true;
    else if (a === "--output-schema") opts.outputSchema = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`unknown argument '${a}'`);
  }

  if (!Number.isInteger(opts.repeats) || opts.repeats < 1) {
    throw new Error(`--repeats must be a positive integer (got ${opts.repeats})`);
  }
  if (opts.maxSteps !== null && (!Number.isInteger(opts.maxSteps) || opts.maxSteps < 1)) {
    throw new Error(`--max-steps must be a positive integer (got ${opts.maxSteps})`);
  }
  parseDurationMs(opts.timeout);

  return opts;
}

async function safeExec(cmd, args, cwd = repoRoot) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { cwd, timeout: 15_000 });

    return stdout.trim();
  } catch {
    return null;
  }
}

/** Same definition as scripts/soak.mjs: a browser flashbrowse launched itself. */
function managedBrowserCount() {
  try {
    const out = execSync("ps -eo args 2>/dev/null || true", { encoding: "utf8" });

    return out
      .split("\n")
      .filter(
        (line) =>
          (line.includes("chrome") && line.includes("flashbrowse-")) ||
          (line.includes("firefox") && line.includes("flashbrowse-ff-")),
      ).length;
  } catch {
    return 0;
  }
}

async function runnerFingerprint() {
  const hash = createHash("sha256");
  for (const rel of RUNNER_FILES) {
    hash.update(rel);
    hash.update(await readFile(path.join(__dirname, rel)));
  }

  return hash.digest("hex");
}

async function collectMetadata(opts) {
  const gitCommit = await safeExec("git", ["rev-parse", "--short", "HEAD"]);
  const gitStatus = await safeExec("git", ["status", "--porcelain"]);
  const binBytes = await readFile(opts.binary);

  return {
    measured_at: new Date().toISOString(),
    git_commit: gitCommit ?? "unknown",
    git_dirty: gitStatus === null ? null : gitStatus.length > 0,
    harness_sha256: await harnessFingerprint(__dirname),
    runner_files: RUNNER_FILES,
    runner_sha256: await runnerFingerprint(),
    node_version: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cpu_model: os.cpus()?.[0]?.model ?? "unknown",
    arm: "a",
    arm_description: "live MCP session driven by a real agent (MiniMax Code)",
    runner: "mcode-exec",
    comparable_to_harness_arms: false,
    model: opts.dryRun ? null : opts.model,
    effort: opts.effort,
    advisor: "off",
    ptc: false,
    mode: opts.mode,
    prompt_mode: opts.promptMode,
    permission: opts.permission,
    output_schema: opts.outputSchema,
    max_steps: opts.maxSteps,
    timeout: opts.timeout,
    mcp_server_name: opts.mcpServerName,
    relay_socket: opts.relaySocket,
    bridge_path: toPortablePath(path.join(__dirname, "lib", "mcode-mcp-bridge.mjs")),
    mcode_path: opts.mcodePath,
    mcode_version: opts.dryRun ? null : await safeExec(opts.mcodePath, ["--version"]),
    tool_set: "full",
    excluded_tools: [],
    exposed_tools: [],
    tool_schema_chars: 0,
    dry_run: opts.dryRun,
    repeats: opts.repeats,
    max_turns: null,
    fixture_base_url: opts.base,
    binary_path: path.relative(repoRoot, opts.binary) || opts.binary,
    binary_version: (await safeExec(opts.binary, ["--version"])) ?? "unknown",
    binary_sha256: createHash("sha256").update(binBytes).digest("hex"),
    chrome_version: await chromeVersion(opts.binary),
  };
}

async function chromeVersion(binary) {
  const doctorRaw = await safeExec(binary, ["doctor", "--json"]);
  if (doctorRaw) {
    try {
      const parsed = JSON.parse(doctorRaw);
      const detail = parsed?.checks?.find((c) => c.check === "chromium")?.detail ?? null;
      if (detail) return detail;
    } catch {
      /* fall through to the binary on PATH */
    }
  }
  const chromeBin = process.env.CHROME_PATH ?? "google-chrome-stable";

  return (await safeExec(chromeBin, ["--version"])) ?? "unknown";
}

function resolveTaskUrl(task, opts) {
  if (task.url) return task.url;
  if (!task.fixture) throw new Error(`task ${task.id} needs url or fixture`);

  return `${opts.base.replace(/\/$/u, "")}/${task.fixture}`;
}

async function verifyBinaryReady(binary) {
  try {
    await access(binary, fsConstants.X_OK);
  } catch (err) {
    throw new Error(
      `release binary unavailable at ${binary} (${err.code ?? err.message}); run 'cargo build --release --workspace' first`,
    );
  }
}

async function runTaskEpisode({ task, url, opts, maxSteps, scratch }) {
  const systemPromptPath = path.join(scratch, "system-prompt.txt");
  const schemaPath = path.join(scratch, "verdict.schema.json");
  const lastMessagePath = path.join(scratch, "last-message.json");
  const streamPath = path.join(scratch, "mcode-stream.jsonl");
  const stderrPath = path.join(scratch, "mcode-stderr.log");
  const diagnosticsDir = path.join(scratch, "diagnostics");
  const systemPrompt = agentSystemPrompt();
  await writeFile(systemPromptPath, `${systemPrompt}\n`);
  if (opts.outputSchema) {
    await writeFile(schemaPath, `${JSON.stringify(verdictSchema(), null, 2)}\n`);
  }
  const prompt = buildTaskPrompt(task, url);
  const args = buildMcodeArgs({
    model: opts.model,
    effort: opts.effort,
    mode: opts.mode,
    promptMode: opts.promptMode,
    permission: opts.permission,
    maxSteps,
    timeout: opts.timeout,
    cwd: scratch,
    systemPromptPath,
    schemaPath,
    lastMessagePath,
    diagnosticsDir,
    outputSchema: opts.outputSchema,
  });

  if (opts.dryRun) {
    return {
      command: [opts.mcodePath, ...args],
      prompt,
      systemPrompt,
      score: { ok: false, failures: [] },
      stats: {
        toolCalls: 0,
        toolNames: [],
        toolErrors: 0,
        initialObservationChars: 0,
        observationChars: 0,
      },
      stream: null,
      agent: null,
      exposedTools: [],
      toolSchemaChars: 0,
      clientConnections: 0,
      serverExited: true,
      lastMessage: null,
      fatalError: null,
    };
  }

  const relay = new McpRelay({ binary: opts.binary, socketPath: opts.relaySocket });
  let score = { ok: false, failures: [] };
  let stream = null;
  let agent = null;
  let exposedTools = [];
  let toolSchemaChars = 0;
  let lastMessage = null;
  let fatalError = null;
  let serverExited = false;

  try {
    await relay.start();
    agent = await runMcodeAgent({
      mcodePath: opts.mcodePath,
      args,
      prompt,
      cwd: scratch,
      stdoutPath: streamPath,
      stderrPath,
      hardTimeoutMs: parseDurationMs(opts.timeout) + 30_000,
    });
    stream = parseMcodeStream(await readFile(streamPath, "utf8"));
    lastMessage = parseVerdictMessage(await readFile(lastMessagePath, "utf8").catch(() => null));
    if (relay.clientConnections === 0) {
      const err = new Error(
        `the agent never connected to the flashbrowse MCP relay at ${opts.relaySocket}; register eval/lib/mcode-mcp-bridge.mjs as the '${opts.mcpServerName}' MCP server`,
      );
      err.category = "harness_error";
      throw err;
    }
    try {
      const tools = await relay.listTools();
      exposedTools = tools.map((tool) => tool?.name).filter((name) => typeof name === "string");
      toolSchemaChars = JSON.stringify(tools).length;
    } catch {
      /* an unreadable tool list is recorded as empty, not fatal */
    }
    score = await checkSuccessMcp(relay, task.success);
  } catch (err) {
    fatalError = err;
  } finally {
    await relay.closeAsync();
    serverExited = await Promise.race([
      relay.exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
  }

  return {
    command: [opts.mcodePath, ...args],
    prompt,
    systemPrompt,
    score,
    stats: relay.stats,
    stream,
    agent,
    exposedTools,
    toolSchemaChars,
    clientConnections: relay.clientConnections,
    serverExited,
    lastMessage,
    fatalError,
  };
}

function classifyEpisode({ opts, outcome }) {
  const stats = outcome.stats;
  const criteriaMet = outcome.score.ok;
  const exposed = outcome.exposedTools;
  const streamTools = outcome.stream?.toolNames ?? [];
  const nonFlashbrowse = [
    ...new Set(streamTools.filter((name) => !isFlashbrowseToolName(name, exposed))),
  ];
  const forbidden = [
    ...new Set(stats.toolNames.filter((name) => FORBIDDEN_AGENT_TOOLS.includes(name))),
  ];
  const violations = [...new Set([...nonFlashbrowse, ...forbidden])];

  let success = !opts.dryRun && criteriaMet && stats.toolCalls > 0 && violations.length === 0;
  let noToolCalls = false;
  let noToolCallsDetail = null;
  if (criteriaMet && stats.toolCalls === 0) {
    success = false;
    noToolCalls = true;
    noToolCallsDetail =
      "no flashbrowse tool calls were made, so the success criteria already held without the tools";
  }

  let fatalError = outcome.fatalError;
  if (!fatalError && outcome.agent?.timedOut) {
    const err = new Error(`mcode exec exceeded the runner deadline (${opts.timeout})`);
    err.category = "timeout";
    fatalError = err;
  }
  if (!fatalError && outcome.agent?.spawnError) {
    const err = new Error(
      `failed to start ${opts.mcodePath}: ${outcome.agent.spawnError.message}`,
    );
    err.category = "harness_error";
    fatalError = err;
  }
  if (!fatalError && outcome.agent && outcome.agent.exitCode !== 0) {
    const why = outcome.agent.signal
      ? `signal ${outcome.agent.signal}`
      : `code ${outcome.agent.exitCode}`;
    const err = new Error(`mcode exec exited with ${why}`);
    err.category = "harness_error";
    fatalError = err;
  }

  let failure;
  if (violations.length > 0 && !fatalError) {
    failure = {
      failure_category: "tool_error",
      failure_detail: `agent used tool(s) outside the allowed flashbrowse set: ${violations.join(", ")}`,
    };
  } else {
    failure = classifyFailure({
      success: success && !fatalError,
      dryRun: opts.dryRun,
      fatalError,
      reachedMaxTurns: false,
      toolErrors: stats.toolErrors,
      scoreFailures: outcome.score.failures,
      noToolCalls,
      noToolCallsDetail,
    });
  }

  return {
    success: success && !fatalError && violations.length === 0,
    criteriaMet,
    nonFlashbrowse,
    forbidden,
    failure_category: failure.failure_category,
    failure_detail: failure.failure_detail,
  };
}

const opts = parseArgs(process.argv);
const allTasks = await loadValidatedTasks(opts.tasksDir);
const tasks = opts.only ? allTasks.filter((task) => task.id === opts.only) : allTasks;
if (opts.only && tasks.length === 0) {
  throw new Error(`no task with id '${opts.only}' under ${opts.tasksDir}`);
}
if (!opts.dryRun) {
  await verifyBinaryReady(opts.binary);
}

const metadata = await collectMetadata(opts);
metadata.task_inputs = tasks.map((task) => {
  const provenance = getTaskProvenance(task);

  return {
    task_id: task.id,
    definition_file: provenance ? toPortablePath(provenance.file) : null,
    definition_sha256: provenance?.sha256 ?? null,
    fixture: task.fixture ?? null,
    url: task.url ?? null,
  };
});
await mkdir(path.dirname(opts.out), { recursive: true });
// Remove a stale artifact first so a crashed run cannot be read as a finished one.
await unlink(opts.out).catch(() => {});

const serializedOpts = {
  ...opts,
  binary: toPortablePath(opts.binary),
  tasksDir: toPortablePath(opts.tasksDir),
  out: toPortablePath(opts.out),
};

async function writeResults(runs) {
  const tmp = `${opts.out}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify({ metadata, opts: serializedOpts, runs }, null, 2));
  await rename(tmp, opts.out);
}

const runs = [];
for (const task of tasks) {
  const url = resolveTaskUrl(task, opts);
  const maxSteps = opts.maxSteps ?? Math.max(DEFAULT_MAX_STEPS, (task.max_turns ?? 8) * 6);
  for (let rep = 0; rep < opts.repeats; rep++) {
    const scratch = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-mcode-eval-"));
    const started = Date.now();
    let outcome;
    try {
      outcome = await runTaskEpisode({ task, url, opts, maxSteps, scratch });
    } catch (err) {
      outcome = {
        command: null,
        prompt: null,
        systemPrompt: null,
        score: { ok: false, failures: [] },
        stats: {
          toolCalls: 0,
          toolNames: [],
          toolErrors: 0,
          initialObservationChars: 0,
          observationChars: 0,
        },
        stream: null,
        agent: null,
        exposedTools: [],
        toolSchemaChars: 0,
        clientConnections: 0,
        serverExited: false,
        lastMessage: null,
        fatalError: err,
      };
    } finally {
      if (opts.keepScratch) {
        console.log(`scratch kept at ${scratch}`);
      } else {
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (opts.dryRun) {
      console.log(`--- ${task.id} dry run ---`);
      console.log(`command: ${outcome.command.join(" ")}`);
      console.log("system prompt:");
      console.log(outcome.systemPrompt);
      console.log("task prompt:");
      console.log(outcome.prompt);
    }

    if (metadata.exposed_tools.length === 0 && outcome.exposedTools.length > 0) {
      metadata.exposed_tools = outcome.exposedTools;
      metadata.tool_schema_chars = outcome.toolSchemaChars;
    }

    const verdict = classifyEpisode({ opts, outcome });
    const stats = outcome.stats;
    const usage = outcome.stream?.usage ?? null;
    const provenance = getTaskProvenance(task);
    runs.push({
      task_id: task.id,
      task_file: provenance ? toPortablePath(provenance.file) : null,
      task_sha256: provenance?.sha256 ?? null,
      target_url: url,
      arm: "a",
      repeat: rep,
      success: verdict.success,
      criteria_met: verdict.criteriaMet,
      turns: outcome.stream?.steps ?? 0,
      tool_calls: stats.toolCalls,
      tool_errors: stats.toolErrors,
      forbidden_tool_calls: verdict.forbidden.length,
      non_flashbrowse_tools: verdict.nonFlashbrowse,
      stream_tool_names: [...new Set(outcome.stream?.toolNames ?? [])].sort(),
      input_tokens: usage?.input ?? null,
      output_tokens: usage?.output ?? null,
      tokens_available: usage !== null,
      usage_includes_cache_read: outcome.stream?.usageIncludesCacheRead ?? null,
      initial_observation_chars: stats.initialObservationChars,
      observation_chars: stats.observationChars,
      tool_schema_chars: outcome.toolSchemaChars,
      wall_ms: Date.now() - started,
      mcode_exit_code: outcome.agent?.exitCode ?? null,
      mcode_timed_out: outcome.agent?.timedOut ?? false,
      agent_done: outcome.lastMessage?.done ?? null,
      agent_summary: outcome.lastMessage?.summary ?? null,
      mcp_clients: outcome.clientConnections,
      mcp_server_exited: outcome.serverExited,
      managed_browser_processes_end: managedBrowserCount(),
      failure_category: verdict.failure_category,
      failure_detail: verdict.failure_detail,
    });
    await writeResults(runs);
    console.log(
      `${task.id} rep=${rep} arm=a success=${verdict.success} criteria_met=${verdict.criteriaMet} steps=${outcome.stream?.steps ?? 0} tool_calls=${stats.toolCalls}${verdict.failure_category ? ` cat=${verdict.failure_category}` : ""}`,
    );
  }
}

console.log(`wrote ${opts.out}`);
