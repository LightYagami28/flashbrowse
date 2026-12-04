import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HARNESS_FILES, harnessFingerprint } from "../lib/provenance.js";

const execFileAsync = promisify(execFile);
const evalRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("harnessFingerprint is stable and covers every listed file", async () => {
  const first = await harnessFingerprint(evalRoot);
  const second = await harnessFingerprint(evalRoot);
  assert.equal(first, second, "the fingerprint must not change between calls");
  assert.match(first, /^[0-9a-f]{64}$/);

  // A listed file that does not exist would be skipped by a lenient
  // implementation while the fingerprint kept claiming to cover it.
  for (const rel of HARNESS_FILES) {
    await assert.doesNotReject(
      () => readFile(path.join(evalRoot, rel)),
      `${rel} is listed in HARNESS_FILES but is missing`,
    );
  }
});

test("harnessFingerprint changes when a scoring source changes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-fingerprint-"));
  try {
    for (const rel of HARNESS_FILES) {
      const target = path.join(dir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "placeholder");
    }
    const before = await harnessFingerprint(dir);
    await writeFile(path.join(dir, "lib/agent.js"), "changed");
    const after = await harnessFingerprint(dir);
    assert.notEqual(
      before,
      after,
      "changing a scoring source must change the fingerprint",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("harnessFingerprint fails when a listed file is missing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-fingerprint-"));
  try {
    await assert.rejects(
      () => harnessFingerprint(dir),
      /ENOENT/,
      "a missing scoring source must fail instead of being skipped",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("report.mjs refuses to summarize a dry run", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-report-"));
  const input = path.join(dir, "dry.json");
  await writeFile(
    input,
    JSON.stringify({
      metadata: { dry_run: true, harness_sha256: "0".repeat(64) },
      runs: [{ arm: "a", success: true, tool_calls: 0, turns: 0 }],
    }),
  );

  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [
        path.join(evalRoot, "report.mjs"),
        "--in",
        input,
        "--out",
        path.join(dir, "out.md"),
      ]),
    (error) => {
      assert.equal(error.code, 1, `expected exit 1, got ${error.code}`);
      assert.match(error.stderr, /dry run/);
      return true;
    },
  );

  await rm(dir, { recursive: true, force: true });
});

test("report.mjs warns when an artifact has no harness provenance", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-report-"));
  const input = path.join(dir, "run.json");
  await writeFile(
    input,
    JSON.stringify({
      metadata: { measured_at: "2026-01-01T00:00:00.000Z" },
      runs: [{ arm: "a", success: true, tool_calls: 3, turns: 2 }],
    }),
  );

  const { stderr } = await execFileAsync(process.execPath, [
    path.join(evalRoot, "report.mjs"),
    "--in",
    input,
    "--out",
    path.join(dir, "out.md"),
  ]);
  // The specific branch, not the "scored by a different harness" one.
  assert.match(stderr, /records no harness_sha256/);

  await rm(dir, { recursive: true, force: true });
});
