#!/usr/bin/env node
/**
 * Load every task JSON recursively, validate schemas and offline JS criteria,
 * and verify fixture pages in Playwright. Does not run an agent.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { checkCriterion } from "./lib/success.js";
import { collectTaskFiles, validateTaskSchema } from "./lib/tasks.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(
    "usage: node verify-tasks.mjs [--base <url>] [--tasks <dir>] [--check-live-urls]",
  );
}

function parseArgs(argv) {
  let base = process.env.FLASHBROWSE_FIXTURE_BASE ?? "http://127.0.0.1:8099";
  let tasksDir = path.join(__dirname, "tasks");
  let checkLiveUrls = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        console.error(`missing value for ${a}`);
        process.exit(2);
      }

      return argv[++i];
    };
    if (a === "--base") base = next();
    else if (a === "--tasks") tasksDir = next();
    else if (a === "--check-live-urls") checkLiveUrls = true;
    else if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      usage();
      process.exit(2);
    }
  }

  return { base, tasksDir, checkLiveUrls };
}

const { base, tasksDir, checkLiveUrls } = parseArgs(process.argv);
const files = await collectTaskFiles(tasksDir);
if (files.length === 0) {
  console.error(`FAIL: no task JSON files found under ${tasksDir}`);
  process.exit(1);
}
const taskFileCount = files.length;

const tasks = [];
const seenIds = new Set();
let failures = 0;

for (const file of files) {
  const rel = path.relative(__dirname, file);
  let task;
  let bytes;
  try {
    bytes = await readFile(file);
    task = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    console.error(`FAIL ${rel}: invalid JSON (${err.message})`);
    failures++;
    continue;
  }
  const schemaErrors = validateTaskSchema(task, seenIds);
  if (schemaErrors.length > 0) {
    console.error(`FAIL ${task.id ?? rel}: ${schemaErrors.join("; ")}`);
    failures++;
    continue;
  }
  tasks.push({
    task,
    rel,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

const needBrowser = tasks.some(
  ({ task }) => Boolean(task.fixture) || (checkLiveUrls && Boolean(task.url)),
);

let browser = null;
let page = null;
let fixtureCount = 0;
let urlCount = 0;
let livePageCount = 0;
let initiallySatisfiedCount = 0;

if (needBrowser) {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
}

try {
  for (const { task, sha256 } of tasks) {
    const isUrlTask = Boolean(task.url);
    if (isUrlTask) urlCount++;
    else fixtureCount++;

    if (isUrlTask && !checkLiveUrls) {
      console.log(
        `SKIP ${task.id} (external URL not opened; schema + evaluate syntax checked offline; sha256=${sha256})`,
      );
      continue;
    }

    const targetUrl = isUrlTask
      ? task.url
      : `${base.replace(/\/$/, "")}/${task.fixture}`;

    let resp;
    try {
      resp = await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 20_000,
      });
    } catch (err) {
      console.error(
        `FAIL ${task.id}: navigation error (${targetUrl}): ${err.message}`,
      );
      failures++;
      continue;
    }
    if (!resp || resp.status() >= 400) {
      console.error(
        `FAIL ${task.id}: navigation status ${resp ? resp.status() : "null"} (${targetUrl})`,
      );
      failures++;
      continue;
    }
    livePageCount++;

    let taskFailed = false;
    let initiallySatisfied = 0;
    const initialMisses = [];
    for (const c of task.success) {
      try {
        const result = await checkCriterion(page, c);
        if (result.ok) {
          initiallySatisfied++;
        } else if (/not found/i.test(result.detail)) {
          console.error(`FAIL ${task.id}: ${result.detail}`);
          failures++;
          taskFailed = true;
        } else {
          initialMisses.push(result.detail);
        }
      } catch (err) {
        console.error(`FAIL ${task.id}: criterion runtime error: ${err.message}`);
        failures++;
        taskFailed = true;
      }
    }
    if (!taskFailed) {
      const passedInitially = initiallySatisfied === task.success.length;
      if (passedInitially) initiallySatisfiedCount++;
      const initialState = initialMisses.length === 0
        ? "all criteria satisfied initially"
        : `${initiallySatisfied}/${task.success.length} criteria satisfied initially; remaining state may require actions`;
      console.log(
        `OK   ${task.id} (${isUrlTask ? "live URL" : "fixture"} reachable; ${initialState}; sha256=${sha256})`,
      );
    }
  }
} finally {
  if (browser) {
    await browser.close();
  }
}

const skippedUrlCount = checkLiveUrls ? 0 : urlCount;
console.log(
  `checked ${taskFileCount} task definitions (${tasks.length} valid): ${fixtureCount} fixture, ${livePageCount} live page checks, ${skippedUrlCount} external URLs skipped offline; ${initiallySatisfiedCount} checked pages satisfied all criteria at initial state; verification failures=${failures}`,
);
process.exit(failures > 0 ? 1 : 0);
