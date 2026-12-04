#!/usr/bin/env node
/**
 * Sequential agent batch runs for more data. One browser per task (via run.mjs).
 *
 *   node run-batch.mjs --manifest batches/agent-sweep.json
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const evalDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(evalDir, "..");
const binary = path.join(root, "target/release/flashbrowse");

function usage() {
  console.log("usage: node run-batch.mjs [--manifest <file.json>]");
}

function parseArgs(argv) {
  let manifest = path.join(evalDir, "batches/agent-sweep.json");
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    } else if (a === "--manifest") {
      if (i + 1 >= argv.length) {
        console.error("missing value for --manifest");
        process.exit(2);
      }
      const m = argv[++i];
      manifest = path.isAbsolute(m) ? m : path.join(evalDir, m);
    } else {
      console.error(`unknown argument: ${a}`);
      usage();
      process.exit(2);
    }
  }

  return { manifest };
}

function runNode(args, { cwd = evalDir, fixtures = false } = {}) {
  const cmd = fixtures
    ? ["with-fixtures.mjs", "--", "node", "run.mjs", ...args]
    : ["run.mjs", ...args];

  return new Promise((resolve, reject) => {
    const child = spawn("node", cmd, { stdio: "inherit", cwd, env: process.env });
    child.on("error", (err) => {
      reject(new Error(`failed to start: ${err.message}`));
    });
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();

        return;
      }
      const reason =
        code == null ? `killed by signal ${signal ?? "unknown"}` : `exit ${code}`;
      reject(new Error(reason));
    });
  });
}

const { manifest } = parseArgs(process.argv);
const batch = JSON.parse(await readFile(manifest, "utf8"));
if (!Array.isArray(batch.jobs) || batch.jobs.length === 0) {
  console.error(`batch manifest has no jobs: ${manifest}`);
  process.exit(1);
}
const log = [];
let failed = 0;

await mkdir(path.join(evalDir, "results"), { recursive: true });

for (const job of batch.jobs) {
  const out = path.isAbsolute(job.out)
    ? job.out
    : path.join(evalDir, "results", job.out);
  const tasksDir = path.isAbsolute(job.tasks)
    ? job.tasks
    : path.join(evalDir, job.tasks);
  const args = [
    "--binary",
    binary,
    "--tasks",
    tasksDir,
    "--arm",
    job.arm ?? "a",
    "--repeats",
    String(job.repeats ?? 1),
    "--out",
    out,
  ];
  if (job.model) args.push("--model", job.model);
  if (job.max_turns != null) args.push("--max-turns", String(job.max_turns));
  if (job.tool_set) args.push("--tool-set", job.tool_set);
  if (job.exclude_tools != null) {
    args.push("--exclude-tools", String(job.exclude_tools));
  }
  if (job.base) args.push("--base", job.base);
  if (job.dry_run) args.push("--dry-run");
  if (job.playwright_action_timeout_ms != null) {
    args.push(
      "--playwright-action-timeout-ms",
      String(job.playwright_action_timeout_ms),
    );
  }

  console.log(`\n=== batch: ${job.id} ===`);
  const t0 = Date.now();
  try {
    await runNode(args, { fixtures: job.fixtures === true });
    log.push({ id: job.id, ok: true, ms: Date.now() - t0, out });
  } catch (e) {
    failed++;
    log.push({ id: job.id, ok: false, ms: Date.now() - t0, error: e.message, out });
    console.error(job.id, e.message);
  }
}

const summaryPath = path.join(evalDir, "results/agent-batch-summary.json");
await writeFile(
  summaryPath,
  JSON.stringify({ manifest, at: new Date().toISOString(), log }, null, 2),
);
console.log(`wrote ${summaryPath}`);
if (failed > 0) {
  console.error(`${failed}/${batch.jobs.length} batch job(s) failed`);
  process.exitCode = 1;
}
