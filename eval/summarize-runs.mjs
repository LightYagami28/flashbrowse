#!/usr/bin/env node
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");

const files = (await readdir(resultsDir)).filter(
  (f) => f.endsWith(".json") && !f.includes("fidelity") && !f.includes("probe") && !f.includes("soak"),
);

const rows = [];
const withdrawnArtifacts = [];
const dryRunArtifacts = [];
for (const f of files) {
  const j = JSON.parse(await readFile(path.join(resultsDir, f), "utf8"));
  if (j.validity?.status === "withdrawn") {
    withdrawnArtifacts.push({ file: f, reason: j.validity.reason ?? "withdrawn" });
    continue;
  }
  if (!j.runs) continue;
  // A dry run executes no tools, so its rows are not passes. Publish its
  // initial-state criterion counts instead of a pass rate, or nothing at all.
  const isDryRun = j.metadata?.dry_run === true || j.opts?.dryRun === true;
  if (isDryRun) {
    const hasCriteria = j.runs.some((r) => typeof r.criteria_met === "boolean");
    if (!hasCriteria) {
      dryRunArtifacts.push({
        file: f,
        reason: "dry run without criteria_met; re-run it to record initial-state counts",
      });
      continue;
    }
    const met = j.runs.filter((r) => r.criteria_met === true).length;
    rows.push({
      file: f,
      model: "dry-run",
      arm: j.opts?.arm ?? "?",
      initial_state_met: met,
      total: j.runs.length,
      rate: Number((met / j.runs.length).toFixed(3)),
      repeats: j.opts?.repeats ?? 1,
      dry_run: true,
    });
    continue;
  }
  const pass = j.runs.filter((r) => r.success).length;
  const model = j.opts?.dryRun ? "dry-run" : (j.opts?.model ?? "?");
  const arm = j.opts?.arm ?? "?";
  rows.push({
    file: f,
    model,
    arm,
    pass,
    total: j.runs.length,
    rate: Number((pass / j.runs.length).toFixed(3)),
    repeats: j.opts?.repeats ?? 1,
  });
}

rows.sort((a, b) => a.file.localeCompare(b.file));
const out = path.join(resultsDir, "agent-summary.json");
await writeFile(
  out,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      rows,
      withdrawn_artifacts: withdrawnArtifacts,
      dry_run_artifacts: dryRunArtifacts,
    },
    null,
    2,
  ),
);
console.table(rows);
console.log(`wrote ${out}`);
