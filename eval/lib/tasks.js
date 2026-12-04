/**
 * Shared task discovery and validation for `run.mjs` and `verify-tasks.mjs`.
 *
 * Both entry points must reject the same definitions: a malformed task must
 * never reach an episode and be scored as a vacuous pass.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { validateCriterion } from "./success.js";

const taskProvenance = new WeakMap();

export function getTaskProvenance(task) {
  return taskProvenance.get(task) ?? null;
}

export async function collectTaskFiles(target) {
  const info = await stat(target);
  if (info.isFile()) {
    return [target];
  }
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTaskFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(full);
    }
  }

  return files;
}

export function validateTaskSchema(task, seenIds) {
  const errors = [];
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    return ["task JSON must be an object"];
  }
  if (typeof task.id !== "string" || !task.id.trim()) {
    errors.push("missing non-empty 'id'");
  } else if (seenIds.has(task.id)) {
    errors.push(`duplicate task id '${task.id}'`);
  } else {
    seenIds.add(task.id);
  }
  if (typeof task.goal !== "string" || !task.goal.trim()) {
    errors.push("missing non-empty 'goal'");
  }
  const hasFixture = typeof task.fixture === "string" && task.fixture.trim() !== "";
  const hasUrl = typeof task.url === "string" && task.url.trim() !== "";
  if (hasFixture === hasUrl) {
    errors.push("task must specify exactly one of 'fixture' or 'url'");
  }
  if (hasUrl) {
    try {
      const parsed = new URL(task.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        errors.push(`url must be http or https (got ${parsed.protocol})`);
      }
    } catch {
      errors.push(`invalid url '${task.url}'`);
    }
  }
  if (
    task.max_turns != null &&
    (!Number.isInteger(task.max_turns) || task.max_turns < 1)
  ) {
    errors.push(`max_turns must be a positive integer (got ${task.max_turns})`);
  }
  if (!Array.isArray(task.success) || task.success.length === 0) {
    errors.push("task must contain a non-empty 'success' array");
  } else {
    for (const c of task.success) {
      const v = validateCriterion(c);
      if (!v.ok) errors.push(v.detail);
    }
  }

  return errors;
}

/**
 * Load and validate every task under a file or directory. Throws on the first
 * invalid definition so a run cannot start with criteria that always pass.
 */
export async function loadValidatedTasks(target) {
  const files = await collectTaskFiles(target);
  if (files.length === 0) {
    throw new Error(`no task JSON files found under ${target}`);
  }
  const seenIds = new Set();
  const tasks = [];
  const failures = [];
  for (const file of files) {
    let task;
    let bytes;
    try {
      bytes = await readFile(file);
      task = JSON.parse(bytes.toString("utf8"));
    } catch (err) {
      failures.push(`${file}: invalid JSON (${err.message})`);
      continue;
    }
    const errors = validateTaskSchema(task, seenIds);
    if (errors.length > 0) {
      failures.push(`${file}: ${errors.join("; ")}`);
      continue;
    }
    taskProvenance.set(task, {
      file: path.resolve(file),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    tasks.push(task);
  }
  if (failures.length > 0) {
    throw new Error(`invalid task definitions:\n${failures.join("\n")}`);
  }

  return tasks;
}
