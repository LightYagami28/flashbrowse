#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { harnessFingerprint } from "./lib/provenance.js";

const evalRoot = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(
    "usage: node report.mjs [--in <run.json>] [--out <report.md>] [--initial-state]",
  );
}

function parseArgs(argv) {
  let input = "results/run.json";
  let output = "EVAL-pilot.md";
  let initialState = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        console.error(`missing value for ${a}`);
        process.exit(2);
      }

      return argv[++i];
    };
    if (a === "--in") input = next();
    else if (a === "--out") output = next();
    else if (a === "--initial-state") initialState = true;
    else if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      usage();
      process.exit(2);
    }
  }

  return { input, output, initialState };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );

  return sorted[idx];
}

function avg(nums) {
  if (nums.length === 0) return 0;

  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

const { input, output, initialState } = parseArgs(process.argv);
const data = JSON.parse(await readFile(input, "utf8"));
if (data.validity?.status === "withdrawn") {
  console.error(
    `${input} is withdrawn and cannot be summarized: ${data.validity.reason ?? "no reason recorded"}`,
  );
  process.exit(1);
}
// A dry run executes no tools, so its rows say nothing about the tools. A pass
// rate computed from it would read exactly like a live result. `--initial-state`
// is the one mode that may summarize one, and it reports criteria_met rather
// than passes.
if (data.metadata?.dry_run === true && !initialState) {
  console.error(
    `${input} is a dry run (metadata.dry_run is true): no tools were executed, so it cannot be reported as a pass rate. Re-run without --dry-run, or pass --initial-state to report its initial-state criterion counts.`,
  );
  process.exit(1);
}
if (!Array.isArray(data.runs) || data.runs.length === 0) {
  console.error(`${input} contains no runs; refusing to report a vacuous result`);
  process.exit(1);
}
const runs = data.runs;
const meta = data.metadata ?? {};

if (initialState && !runs.some((r) => typeof r.criteria_met === "boolean")) {
  console.error(
    `${input} records no criteria_met field, so its initial-state counts cannot be reported. Re-run it with --dry-run to record them.`,
  );
  process.exit(1);
}

// Provenance: an artifact without a harness fingerprint cannot be tied to the
// scoring code, and one that disagrees with this tree was produced by a
// different harness version.
const currentHarness = await harnessFingerprint(evalRoot);
const recordedHarness =
  typeof meta.harness_sha256 === "string" ? meta.harness_sha256 : null;
if (!recordedHarness) {
  console.error(
    `${input} records no harness_sha256, so it cannot be tied to the harness that scored it. Treat its numbers as unverified.`,
  );
} else if (recordedHarness !== currentHarness) {
  console.error(
    `${input} was scored by a different harness (artifact ${recordedHarness.slice(0, 12)}, current ${currentHarness.slice(0, 12)}). Re-run before quoting its numbers.`,
  );
}

const byArm = new Map();
const taxonomy = new Map();

for (const r of runs) {
  const k = r.arm ?? "?";
  if (!byArm.has(k)) byArm.set(k, []);
  byArm.get(k).push(r);

  const cat = r.success ? "pass" : (r.failure_category ?? "unknown");
  taxonomy.set(cat, (taxonomy.get(cat) ?? 0) + 1);
}

let md = "# flashbrowse eval (generated)\n\n";

if (Object.keys(meta).length > 0) {
  md += "## Run metadata\n\n";
  if (meta.measured_at) md += `- measured_at: ${meta.measured_at}\n`;
  if (meta.git_commit) md += `- git_commit: ${meta.git_commit}\n`;
  if (recordedHarness) {
    md += `- harness_sha256: \`${recordedHarness.slice(0, 12)}\`\n`;
  }
  if (meta.model) md += `- model: \`${meta.model}\`\n`;
  if (meta.llm_provider !== undefined) {
    md += `- llm: ${meta.llm_provider ?? "none"} (${meta.llm_base_url ?? "no base url"}, live=${meta.llm_live === true})\n`;
  }
  if (meta.mcp_call_timeout_ms != null) {
    md += `- mcp_call_timeout_ms: ${meta.mcp_call_timeout_ms}\n`;
  }
  if (meta.playwright_action_timeout_ms != null) {
    md += `- playwright_action_timeout_ms: ${meta.playwright_action_timeout_ms}\n`;
  }
  if (meta.dry_run === true) {
    md += `- dry_run: true (no tools were executed)\n`;
  }
  if (meta.binary_version) md += `- binary_version: ${meta.binary_version}\n`;
  if (meta.binary_sha256) md += `- binary_sha256: \`${meta.binary_sha256.slice(0, 12)}\`\n`;
  if (meta.chrome_version) md += `- chrome: ${meta.chrome_version}\n`;
  if (meta.playwright_chromium_version) {
    md += `- playwright_chromium: ${meta.playwright_chromium_version}\n`;
  }
  if (meta.tool_set) {
    md += `- tool_set: ${meta.tool_set} (excluded: ${(meta.excluded_tools ?? []).join(", ") || "none"}, schema_chars=${meta.tool_schema_chars ?? 0})\n`;
  }
  md += "\n";
}

md += "## Summary by arm\n\n";
const countLabel = initialState ? "Criteria met" : "Pass";
md += `| Arm | ${countLabel} | Total | Rate | Avg Turns | In Tokens | Out Tokens | p50 ms | p95 ms | Init Obs | Total Obs |\n`;
md +=
  "|-----|------|-------|------|-----------|-----------|------------|--------|--------|----------|-----------|\n";

for (const [arm, group] of byArm) {
  const n = group.length;
  const ok = initialState
    ? group.filter((r) => r.criteria_met === true).length
    : group.filter((r) => r.success).length;
  const rate = n ? ((100 * ok) / n).toFixed(1) : "0.0";
  const avgTurns = avg(group.map((r) => Number(r.turns ?? 0))).toFixed(2);
  const inTok = group.reduce((s, r) => s + Number(r.input_tokens ?? 0), 0);
  const outTok = group.reduce((s, r) => s + Number(r.output_tokens ?? 0), 0);
  const latencies = group
    .map((r) => Number(r.wall_ms ?? 0))
    .sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const initRows = group
    .map((r) => r.initial_observation_chars)
    .filter((v) => v != null);
  const initObs =
    initRows.length > 0 ? String(Math.round(avg(initRows.map(Number)))) : "-";
  const totalObs = Math.round(
    avg(group.map((r) => Number(r.observation_chars ?? 0))),
  );
  md += `| ${arm} | ${ok} | ${n} | ${rate}% | ${avgTurns} | ${inTok} | ${outTok} | ${p50} | ${p95} | ${initObs} | ${totalObs} |\n`;
}

if (initialState) {
  md +=
    "\nInitial-state counts: how many tasks already satisfied their success criteria on the freshly opened page, with no tool calls at all. This is not a pass rate.\n";
}

md += "\n## Failure taxonomy\n\n";
md += "| Category | Count |\n|----------|-------|\n";
for (const [cat, count] of [...taxonomy.entries()].sort((a, b) =>
  a[0].localeCompare(b[0]),
)) {
  md += `| ${cat} | ${count} |\n`;
}

md += "\n## Per run\n\n";
for (const r of runs) {
  const cat = r.failure_category ?? "";
  const detail = r.failure_detail ? ` (${r.failure_detail})` : "";
  md += `- ${r.task_id} arm=${r.arm} rep=${r.repeat} success=${r.success} criteria_met=${r.criteria_met ?? "n/a"} turns=${r.turns} ms=${r.wall_ms ?? 0} ${cat}${detail}\n`;
}

await writeFile(output, md);
console.log(`wrote ${output}`);
