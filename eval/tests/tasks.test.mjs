import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getTaskProvenance,
  loadValidatedTasks,
  validateTaskSchema,
} from "../lib/tasks.js";

function validTask(overrides = {}) {
  return {
    id: "valid",
    fixture: "basic.html",
    goal: "Open the page",
    success: [{ kind: "dom_text", selector: "#a", equals: "x" }],
    ...overrides,
  };
}

test("validateTaskSchema accepts a well-formed task", () => {
  assert.deepEqual(validateTaskSchema(validTask(), new Set()), []);
});

test("validateTaskSchema rejects vacuous success definitions", () => {
  const seen = new Set();
  assert.match(
    validateTaskSchema(validTask({ success: [] }), seen).join("\n"),
    /success/,
  );
  assert.match(
    validateTaskSchema(
      validTask({ success: [{ kind: "dom_text", selector: "#a" }] }),
      seen,
    ).join("\n"),
    /equals|includes/,
  );
  assert.match(
    validateTaskSchema(validTask({ success: [{ kind: "evaluate" }] }), seen).join(
      "\n",
    ),
    /expression/,
  );
});

test("validateTaskSchema rejects a task with both fixture and url or neither", () => {
  const seen = new Set();
  assert.match(
    validateTaskSchema(
      validTask({ url: "https://example.com/" }),
      seen,
    ).join("\n"),
    /exactly one/,
  );
  assert.match(
    validateTaskSchema(
      validTask({ fixture: undefined }),
      seen,
    ).join("\n"),
    /exactly one/,
  );
});

test("loadValidatedTasks refuses to load any invalid task", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-tasks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, "good.json"),
    JSON.stringify(validTask()),
    "utf8",
  );
  await writeFile(
    path.join(dir, "bad.json"),
    JSON.stringify(validTask({ id: "bad", success: [] })),
    "utf8",
  );

  await assert.rejects(loadValidatedTasks(dir), /invalid task definitions/);
});

test("loadValidatedTasks returns every task when all definitions are valid", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "flashbrowse-tasks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, "a.json"),
    JSON.stringify(validTask({ id: "a" })),
    "utf8",
  );
  await writeFile(
    path.join(dir, "b.json"),
    JSON.stringify(validTask({ id: "b", fixture: "other.html" })),
    "utf8",
  );

  const tasks = await loadValidatedTasks(dir);
  assert.deepEqual(
    tasks.map((task) => task.id),
    ["a", "b"],
  );
  const provenance = getTaskProvenance(tasks[0]);
  assert.match(provenance.file, /a\.json$/);
  assert.match(provenance.sha256, /^[0-9a-f]{64}$/);
});
