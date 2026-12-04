#!/usr/bin/env node
/**
 * Run a command with the fixture HTTP server up for the whole child lifetime.
 *
 *   node with-fixtures.mjs [--cwd <dir>] -- <command> [args...]
 */

import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(
  __dirname,
  "..",
  "crates/flashbrowse-core/tests/fixtures",
);

function usage() {
  console.log(
    "usage: node with-fixtures.mjs [--cwd <dir>] -- <command> [args...]",
  );
}

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
if (dash < 0 && (argv.includes("--help") || argv.includes("-h"))) {
  usage();
  process.exit(0);
}
if (dash < 0 || dash === argv.length - 1) {
  usage();
  process.exit(2);
}

let childCwd = __dirname;
const wrapperArgs = argv.slice(0, dash);
for (let i = 0; i < wrapperArgs.length; i++) {
  if (wrapperArgs[i] === "--help" || wrapperArgs[i] === "-h") {
    usage();
    process.exit(0);
  } else if (wrapperArgs[i] === "--cwd") {
    const val = wrapperArgs[++i];
    if (!val) {
      console.error("missing directory for --cwd");
      process.exit(2);
    }
    childCwd = path.resolve(process.cwd(), val);
  } else {
    console.error(`unknown wrapper argument: ${wrapperArgs[i]}`);
    process.exit(2);
  }
}
const cmd = argv.slice(dash + 1);

let port = Number(process.env.FLASHBROWSE_FIXTURE_PORT ?? "8099");
if (process.env.FLASHBROWSE_FIXTURE_PORT == null) {
  for (const p of [8099, 8098, 8097]) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once("error", reject);
        s.listen(p, "127.0.0.1", () => {
          s.close(resolve);
        });
      });
      port = p;
      break;
    } catch {
      /* try next */
    }
  }
}

for (let i = 0; i < cmd.length; i++) {
  let explicitBase = null;
  if (cmd[i] === "--base" && i + 1 < cmd.length) {
    explicitBase = cmd[i + 1];
  } else if (cmd[i].startsWith("--base=")) {
    explicitBase = cmd[i].slice("--base=".length);
  }
  if (explicitBase) {
    try {
      const parsed = new URL(explicitBase);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        const basePort =
          parsed.port || (parsed.protocol === "https:" ? "443" : "80");
        if (basePort !== String(port)) {
          console.error(
            `error: fixture server bound port ${port}, but command specifies --base ${explicitBase}; free port ${basePort} or omit --base to use FLASHBROWSE_FIXTURE_BASE`,
          );
          process.exit(2);
        }
      }
    } catch {
      /* let child validate invalid --base */
    }
  }
}

process.stdout.write(`fixture server on http://127.0.0.1:${port}\n`);
const server = spawn(
  "python3",
  ["-m", "http.server", String(port), "--bind", "127.0.0.1", "--directory", fixtures],
  { stdio: "inherit" },
);

const serverExited = new Promise((resolve) => {
  server.once("exit", resolve);
  server.once("error", resolve);
});

let child = null;
let childExited = null;
let shuttingDown = false;

function exitCodeFor(code, signal) {
  if (Number.isInteger(code)) return code;
  const table = os.constants?.signals ?? {};
  const num = signal ? table[signal] : 0;
  // A process killed by a signal is never a success. Follow the shell
  // convention (128 + signal number) so callers can tell it apart from 0.
  return typeof num === "number" && num > 0 ? 128 + num : 1;
}

function killTree(proc, signal) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  try {
    if (process.platform !== "win32" && proc.pid) {
      // Negative pid addresses the whole process group, so a shell or npm
      // wrapper does not leave the actual browser child behind.
      process.kill(-proc.pid, signal);

      return;
    }
  } catch {
    /* fall through to a direct kill */
  }
  try {
    proc.kill(signal);
  } catch {
    /* already gone */
  }
}

async function stopProc(proc, exited, signal, graceMs) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  killTree(proc, signal);
  const done = await Promise.race([
    exited.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), graceMs)),
  ]);
  if (!done) {
    killTree(proc, "SIGKILL");
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 300)),
    ]);
  }
}

async function shutdown(code, signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopProc(child, childExited, signal, 3000);
  await stopProc(server, serverExited, "SIGTERM", 1500);
  process.exit(code ?? 0);
}

process.on("SIGINT", () => {
  void shutdown(130, "SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown(143, "SIGTERM");
});
process.on("uncaughtException", (err) => {
  console.error(err?.stack ?? String(err));
  void shutdown(1);
});
process.on("unhandledRejection", (err) => {
  console.error(err?.stack ?? String(err));
  void shutdown(1);
});

async function waitForServerReady(targetPort, proc, timeoutMs = 5000) {
  let earlyExit = null;
  let spawnErr = null;
  proc.once("error", (e) => {
    spawnErr = e;
  });
  proc.once("exit", (code, signal) => {
    earlyExit = signal ? `signal ${signal}` : `code ${code}`;
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnErr) throw spawnErr;
    if (earlyExit !== null) {
      throw new Error(`fixture server exited early (${earlyExit})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${targetPort}/`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.status < 500) return;
    } catch {
      /* retry until listening */
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  throw new Error(
    `fixture server on 127.0.0.1:${targetPort} did not become ready within ${timeoutMs}ms`,
  );
}

try {
  await waitForServerReady(port, server);
} catch (err) {
  console.error(err.message);
  await shutdown(1);
}

child = spawn(cmd[0], cmd.slice(1), {
  stdio: "inherit",
  detached: process.platform !== "win32",
  env: {
    ...process.env,
    FLASHBROWSE_FIXTURE_PORT: String(port),
    FLASHBROWSE_FIXTURE_BASE: `http://127.0.0.1:${port}`,
  },
  cwd: childCwd,
});
childExited = new Promise((resolve) => {
  child.once("exit", resolve);
  child.once("error", resolve);
});

child.on("error", (err) => {
  console.error(`failed to start child command: ${err.message}`);
  void shutdown(1);
});
child.on("exit", (code, signal) => {
  void shutdown(exitCodeFor(code, signal));
});
