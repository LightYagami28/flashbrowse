/**
 * Harness provenance.
 *
 * An eval artifact is only meaningful next to the code that produced it. The
 * committed results carried metadata keys this harness never wrote, so nothing
 * could prove which version of the scoring path generated them. This module
 * fingerprints the sources that decide a run's score so an artifact can be
 * tied to them.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

/** Sources that decide a run's score, relative to the eval directory. */
export const HARNESS_FILES = [
  "run.mjs",
  "run-batch.mjs",
  "verify-tasks.mjs",
  "with-fixtures.mjs",
  "report.mjs",
  "lib/agent.js",
  "lib/llm.js",
  "lib/mcp.js",
  "lib/observe.js",
  "lib/playwright-driver.js",
  "lib/provenance.js",
  "lib/success-mcp.js",
  "lib/success.js",
  "lib/tasks.js",
];

/** SHA-256 over the harness sources, stable for a given tree. */
export async function harnessFingerprint(root) {
  const hash = createHash("sha256");
  for (const rel of HARNESS_FILES) {
    // A missing file must fail loudly: a fingerprint that silently skipped a
    // scoring source would keep claiming to cover it.
    const contents = await readFile(path.join(root, rel));
    hash.update(rel);
    hash.update(contents);
  }

  return hash.digest("hex");
}
