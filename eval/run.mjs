#!/usr/bin/env node
/**
 * MCP agent loop for task eval.
 *
 * Arms:
 *   a     live MCP session (compressed nested tree, stateful multi-turn)
 *   e     Playwright baseline (live ariaSnapshot YAML + Playwright actions)
 *
 * Agent runs need OPENROUTER_API_KEY or OPENAI_API_KEY (or LLM_BASE_URL for
 * local testing). Use --dry-run to exercise setup + scoring without an LLM.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ARM_DESCRIPTIONS,
  DEFAULT_EXCLUDED_TOOLS,
  classifyFailure,
  mapMcpToolsToOpenAi,
  resolveEffectiveMaxTurns,
  runAgentLoop,
  validateArmConfiguration,
} from "./lib/agent.js";
import { chat, defaultModel, llmProvenance } from "./lib/llm.js";
import { McpClient } from "./lib/mcp.js";
import {
  PlaywrightDriver,
  parseActionTimeoutMs,
  playwrightActionTimeoutMs,
  setPlaywrightActionTimeout,
} from "./lib/playwright-driver.js";
import { harnessFingerprint } from "./lib/provenance.js";
import { checkSuccessMcp } from "./lib/success-mcp.js";
import { checkSuccess } from "./lib/success.js";
import { getTaskProvenance, loadValidatedTasks } from "./lib/tasks.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..");

function usage() {
  console.log(
    "usage: node run.mjs [--arm a|e] [--tasks <dir|file>] [--repeats <n>] [--max-turns <n>] [--tool-set full|minimal] [--exclude-tools <csv>] [--playwright-action-timeout-ms <n>] [--dry-run] [--model <id>] [--binary <path>] [--base <url>] [--out <file>]",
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

function parseArgs(argv) {
  const opts = {
    base: process.env.FLASHBROWSE_FIXTURE_BASE ?? "http://127.0.0.1:8099",
    binary: path.join(repoRoot, "target", "release", "flashbrowse"),
    tasksDir: path.join(__dirname, "tasks", "pilot"),
    arm: "a",
    repeats: 1,
    out: path.join(__dirname, "results", "run.json"),
    dryRun: false,
    model: defaultModel(),
    maxTurns: 8,
    maxTurnsExplicit: false,
    toolSet: "full",
    excludeTools: [...DEFAULT_EXCLUDED_TOOLS],
    excludeToolsExplicit: false,
    playwrightActionTimeoutMs: null,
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
    else if (a === "--arm") opts.arm = next();
    else if (a === "--repeats") opts.repeats = Number(next());
    else if (a === "--out") opts.out = path.resolve(process.cwd(), next());
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--model") opts.model = next();
    else if (a === "--max-turns") {
      opts.maxTurns = Number(next());
      opts.maxTurnsExplicit = true;
    } else if (a === "--tool-set") opts.toolSet = next();
    else if (a === "--playwright-action-timeout-ms") {
      opts.playwrightActionTimeoutMs = parseActionTimeoutMs(next());
    }
    else if (a === "--exclude-tools") {
      const raw = next().trim();
      opts.excludeTools = raw
        ? raw.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      opts.excludeToolsExplicit = true;
    } else {
      throw new Error(`unknown argument '${a}'`);
    }
  }

  if (opts.arm === "e" && !opts.excludeToolsExplicit) {
    opts.excludeTools = [];
  }
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1) {
    throw new Error(`--repeats must be a positive integer (got ${opts.repeats})`);
  }
  if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1) {
    throw new Error(`--max-turns must be a positive integer (got ${opts.maxTurns})`);
  }

  return opts;
}

function resolveTaskUrl(task, opts) {
  if (task.url) return task.url;
  if (!task.fixture) throw new Error(`task ${task.id} needs url or fixture`);

  return `${opts.base.replace(/\/$/, "")}/${task.fixture}`;
}

async function safeExec(cmd, args, cwd = repoRoot) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd,
      timeout: 15_000,
    });

    return stdout.trim();
  } catch {
    return null;
  }
}

async function collectMetadata(opts) {
  const gitCommit = await safeExec("git", ["rev-parse", "--short", "HEAD"]);
  const gitStatus = await safeExec("git", ["status", "--porcelain"]);
  const metadata = {
    measured_at: new Date().toISOString(),
    git_commit: gitCommit ?? "unknown",
    git_dirty: gitStatus === null ? null : gitStatus.length > 0,
    harness_sha256: await harnessFingerprint(__dirname),
    node_version: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cpu_model: os.cpus()?.[0]?.model ?? "unknown",
    arm: opts.arm,
    arm_description: ARM_DESCRIPTIONS[opts.arm] ?? opts.arm,
    model: opts.dryRun ? null : opts.model,
    // A dry run never requests a completion, so it must not claim provenance for
    // a provider it never called.
    ...(opts.dryRun
      ? { llm_provider: null, llm_base_url: null, llm_live: false }
      : llmProvenance()),
    // The arms do not share a per-action budget: Arm A gets the MCP client's
    // 120s tools/call timeout, Arm E gets the Playwright action timeout below.
    // Record both so a comparison cannot hide the difference.
    mcp_call_timeout_ms: 120_000,
    playwright_action_timeout_ms: playwrightActionTimeoutMs(),
    tool_set: opts.toolSet,
    excluded_tools: opts.excludeTools,
    exposed_tools: [],
    tool_schema_chars: 0,
    dry_run: opts.dryRun,
    repeats: opts.repeats,
    max_turns: opts.maxTurnsExplicit ? opts.maxTurns : null,
    fixture_base_url: opts.base,
  };

  if (opts.arm === "e") {
    metadata.binary_path = null;
    metadata.binary_version = null;
    metadata.binary_sha256 = null;
    metadata.chrome_version = null;
    metadata.playwright_version = require("playwright/package.json").version;
  } else {
    const binBytes = await readFile(opts.binary);
    metadata.binary_path = path.relative(repoRoot, opts.binary) || opts.binary;
    metadata.binary_version =
      (await safeExec(opts.binary, ["--version"])) ?? "unknown";
    metadata.binary_sha256 = createHash("sha256").update(binBytes).digest("hex");

    const doctorRaw = await safeExec(opts.binary, ["doctor", "--json"]);
    let chromeDetail = null;
    if (doctorRaw) {
      try {
        const parsed = JSON.parse(doctorRaw);
        chromeDetail =
          parsed?.checks?.find((c) => c.check === "chromium")?.detail ?? null;
      } catch {
        chromeDetail = null;
      }
    }
    if (!chromeDetail) {
      const chromeBin = process.env.CHROME_PATH ?? "google-chrome-stable";
      chromeDetail = await safeExec(chromeBin, ["--version"]);
    }
    metadata.chrome_version = chromeDetail ?? "unknown";
  }

  return metadata;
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

async function runPlaywrightEpisode({ task, url, opts, maxTurns, metadata }) {
  const driver = new PlaywrightDriver();
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let initialObservationChars = 0;
  let observationChars = 0;
  let toolSchemaChars = 0;
  let success = false;
  let fatalError = null;
  let reachedMaxTurns = false;
  let scoreFailures = [];

  try {
    await driver.launch();
    if (!metadata.playwright_chromium_version) {
      metadata.playwright_chromium_version = driver.browserVersion();
      metadata.playwright_chromium_executable = driver.chromiumExecutablePath();
    }
    const { tools, exposedToolNames, toolSchemaChars: schemaChars } =
      driver.toolDefinitions({
        toolSet: opts.toolSet,
        excludeTools: opts.excludeTools,
        strictExclusions: opts.excludeToolsExplicit,
      });
    toolSchemaChars = schemaChars;
    if (metadata.exposed_tools.length === 0) {
      metadata.exposed_tools = exposedToolNames;
      metadata.tool_schema_chars = schemaChars;
    }

    const openRes = await driver.callToolRaw("playwright_open", { url });
    if (!openRes.ok) {
      const err = new Error(openRes.text);
      err.category = "harness_error";
      throw err;
    }
    initialObservationChars = openRes.text.length;
    observationChars = initialObservationChars;

    if (!opts.dryRun) {
      const loopResult = await runAgentLoop({
        task,
        arm: opts.arm,
        maxTurns,
        model: opts.model,
        tools,
        initialObservation: openRes.text,
        executeTool: (name, args) => driver.callToolRaw(name, args),
        chatFn: chat,
      });
      turns = loopResult.turns;
      inputTokens = loopResult.inputTokens;
      outputTokens = loopResult.outputTokens;
      toolCalls = loopResult.toolCalls;
      toolErrors = loopResult.toolErrors;
      initialObservationChars = loopResult.initialObservationChars;
      observationChars = loopResult.observationChars;
      reachedMaxTurns = loopResult.reachedMaxTurns;
    }

    const score = await checkSuccess(await driver.ensureActivePage(), task.success);
    success = score.ok;
    scoreFailures = score.failures;
  } catch (err) {
    fatalError = err;
  } finally {
    await driver.close();
  }

  return {
    turns,
    inputTokens,
    outputTokens,
    toolCalls,
    toolErrors,
    initialObservationChars,
    observationChars,
    toolSchemaChars,
    success,
    fatalError,
    reachedMaxTurns,
    scoreFailures,
  };
}

async function runMcpEpisode({ task, url, opts, maxTurns, metadata }) {
  const mcp = new McpClient(opts.binary);
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let initialObservationChars = 0;
  let observationChars = 0;
  let toolSchemaChars = 0;
  let success = false;
  let fatalError = null;
  let reachedMaxTurns = false;
  let scoreFailures = [];

  try {
    await mcp.initialize();
    const mcpTools = await mcp.listTools();
    const { tools, exposedToolNames, toolSchemaChars: schemaChars } =
      mapMcpToolsToOpenAi(mcpTools, {
        toolSet: opts.toolSet,
        excludeTools: opts.excludeTools,
        strictExclusions: opts.excludeToolsExplicit,
      });
    toolSchemaChars = schemaChars;
    if (metadata.exposed_tools.length === 0) {
      metadata.exposed_tools = exposedToolNames;
      metadata.tool_schema_chars = schemaChars;
    }

    const openTree = await mcp.callTool("browser_open", { url });
    const initialObservation = openTree;
    initialObservationChars = initialObservation.length;
    observationChars = initialObservationChars;

    if (!opts.dryRun) {
      const loopResult = await runAgentLoop({
        task,
        arm: opts.arm,
        maxTurns,
        model: opts.model,
        tools,
        initialObservation,
        executeTool: (name, args) => mcp.callToolRaw(name, args),
        chatFn: chat,
      });
      turns = loopResult.turns;
      inputTokens = loopResult.inputTokens;
      outputTokens = loopResult.outputTokens;
      toolCalls = loopResult.toolCalls;
      toolErrors = loopResult.toolErrors;
      initialObservationChars = loopResult.initialObservationChars;
      observationChars = loopResult.observationChars;
      reachedMaxTurns = loopResult.reachedMaxTurns;
    }

    const score = await checkSuccessMcp(mcp, task.success);
    success = score.ok;
    scoreFailures = score.failures;
  } catch (err) {
    fatalError = err;
  } finally {
    await mcp.closeAsync();
  }

  return {
    turns,
    inputTokens,
    outputTokens,
    toolCalls,
    toolErrors,
    initialObservationChars,
    observationChars,
    toolSchemaChars,
    success,
    fatalError,
    reachedMaxTurns,
    scoreFailures,
  };
}

const opts = parseArgs(process.argv);
if (opts.playwrightActionTimeoutMs !== null) {
  setPlaywrightActionTimeout(opts.playwrightActionTimeoutMs);
}
const tasks = await loadValidatedTasks(opts.tasksDir);
validateArmConfiguration(opts, tasks);
if (opts.arm !== "e") {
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
// Remove a stale artifact before the first episode so a crashed run cannot be
// mistaken for a successful one by a later report.
await unlink(opts.out).catch(() => {});

const serializedOpts = {
  ...opts,
  binary: toPortablePath(opts.binary),
  tasksDir: toPortablePath(opts.tasksDir),
  out: toPortablePath(opts.out),
  model: opts.dryRun ? null : opts.model,
};

async function writeResults(runs) {
  const tmp = `${opts.out}.tmp-${process.pid}`;
  await writeFile(
    tmp,
    JSON.stringify({ metadata, opts: serializedOpts, runs }, null, 2),
  );
  await rename(tmp, opts.out);
}

const runs = [];
for (const task of tasks) {
  const url = resolveTaskUrl(task, opts);
  const maxTurns = resolveEffectiveMaxTurns(task, opts);
  for (let rep = 0; rep < opts.repeats; rep++) {
    const started = Date.now();
    const provenance = getTaskProvenance(task);
    const outcome =
      opts.arm === "e"
        ? await runPlaywrightEpisode({ task, url, opts, maxTurns, metadata })
        : await runMcpEpisode({ task, url, opts, maxTurns, metadata });

    // A pass has to be earned with at least one live tool call. Criteria that
    // already hold on the freshly opened page prove nothing about the tools,
    // and a dry run never executes a tool at all, so neither counts as a pass.
    const criteriaMet = outcome.success;
    let success = criteriaMet;
    let noToolCalls = false;
    let noToolCallsDetail = null;
    if (criteriaMet && (opts.dryRun || outcome.toolCalls === 0)) {
      success = false;
      noToolCalls = true;
      noToolCallsDetail = opts.dryRun
        ? "dry run: no tools were executed, so the criteria were not earned live"
        : "no tool calls were made, so the success criteria already held without the tools";
    }

    const { failure_category, failure_detail } = classifyFailure({
      success,
      dryRun: opts.dryRun,
      fatalError: outcome.fatalError,
      reachedMaxTurns: outcome.reachedMaxTurns,
      toolErrors: outcome.toolErrors,
      scoreFailures: outcome.scoreFailures,
      noToolCalls,
      noToolCallsDetail,
    });

    runs.push({
      task_id: task.id,
      task_file: provenance ? toPortablePath(provenance.file) : null,
      task_sha256: provenance?.sha256 ?? null,
      target_url: url,
      arm: opts.arm,
      repeat: rep,
      success,
      criteria_met: criteriaMet,
      turns: outcome.turns,
      tool_calls: outcome.toolCalls,
      tool_errors: outcome.toolErrors,
      input_tokens: outcome.inputTokens,
      output_tokens: outcome.outputTokens,
      initial_observation_chars: outcome.initialObservationChars,
      observation_chars: outcome.observationChars,
      tool_schema_chars: outcome.toolSchemaChars,
      wall_ms: Date.now() - started,
      failure_category,
      failure_detail,
    });
    await writeResults(runs);
    console.log(
      `${task.id} rep=${rep} arm=${opts.arm} success=${success} criteria_met=${criteriaMet} turns=${outcome.turns}${failure_category ? ` cat=${failure_category}` : ""}`,
    );
  }
}

console.log(`wrote ${opts.out}`);
