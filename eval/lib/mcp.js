import { spawn } from "node:child_process";
import readline from "node:readline";

function taggedError(message, category, extra = {}) {
  const err = new Error(message);
  err.category = category;
  Object.assign(err, extra);

  return err;
}

/** Minimal MCP stdio client (JSON-RPC, one response per id). */
export class McpClient {
  #proc;
  #rl;
  #pending = new Map();
  #nextId = 1;
  #closed = false;
  #exitError = null;
  #exited;
  #resolveExited;

  constructor(binary, env = {}) {
    this.#exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
    this.#proc = spawn(binary, ["mcp"], {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...env },
    });
    this.#rl = readline.createInterface({ input: this.#proc.stdout });
    this.#rl.on("line", (line) => this.#onLine(line));
    this.#proc.stdin.on("error", (err) => {
      if (!this.#closed) {
        this.#failAll(
          taggedError(
            `mcp stdin error: ${err.message}`,
            "harness_error",
          ),
        );
      }
    });
    this.#proc.on("error", (err) => {
      this.#failAll(
        taggedError(
          `failed to spawn mcp server (${binary}): ${err.message}`,
          "harness_error",
        ),
      );
      this.#resolveExited();
    });
    this.#proc.on("exit", (code, signal) => {
      this.#resolveExited();
      if (this.#closed) return;
      const why = signal ? `signal ${signal}` : `code ${code}`;
      this.#failAll(
        taggedError(
          `mcp server exited unexpectedly (${why})`,
          "harness_error",
        ),
      );
    });
  }

  #failAll(err) {
    if (!this.#exitError) {
      this.#exitError = err;
    }
    for (const [id, entry] of this.#pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.#pending.delete(id);
    }
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id != null && this.#pending.has(msg.id)) {
      const entry = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          taggedError(
            msg.error.message ?? JSON.stringify(msg.error),
            "harness_error",
            { code: msg.error.code, rpcError: true },
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  request(method, params, { timeoutMs = 120_000 } = {}) {
    if (this.#closed) {
      return Promise.reject(
        taggedError("mcp client is closed", "harness_error"),
      );
    }
    if (this.#exitError) {
      return Promise.reject(this.#exitError);
    }
    const id = this.#nextId++;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        reject(
          taggedError(
            `mcp request '${method}' timed out after ${timeoutMs}ms`,
            "timeout",
          ),
        );
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#proc.stdin.write(`${frame}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(
          taggedError(
            `mcp stdin write failed: ${err.message}`,
            "harness_error",
          ),
        );
      }
    });
  }

  notify(method, params = {}) {
    if (this.#closed || this.#exitError) return;
    const frame = JSON.stringify({ jsonrpc: "2.0", method, params });
    try {
      this.#proc.stdin.write(`${frame}\n`);
    } catch {
      /* handled by stdin error listener */
    }
  }

  async initialize() {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "flashbrowse-eval", version: "0.1.0" },
    });
    // JSON-RPC notification: no id, no response.
    this.notify("notifications/initialized", {});
  }

  async listTools() {
    const result = await this.request("tools/list", {});

    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callToolRaw(name, arguments_ = {}) {
    let result;
    try {
      result = await this.request("tools/call", {
        name,
        arguments: arguments_,
      });
    } catch (err) {
      // A JSON-RPC error response or a per-call timeout means the tool failed:
      // hand it back to the model. Only transport death is fatal for the run.
      if (err?.rpcError || err?.category === "timeout") {
        return {
          ok: false,
          text: err.message,
          isError: true,
          category: "tool_error",
        };
      }
      if (err?.code === -32602 || err?.code === -32601) {
        return {
          ok: false,
          text: err.message,
          isError: true,
          category: "tool_error",
        };
      }
      throw err;
    }

    const text =
      result?.content?.find((c) => c.type === "text")?.text ??
      result?.content?.[0]?.text ??
      "";
    if (result?.isError) {
      return {
        ok: false,
        text: text || "tool error",
        isError: true,
        category: "tool_error",
      };
    }

    return { ok: true, text, isError: false, category: null };
  }

  async callTool(name, arguments_ = {}) {
    const res = await this.callToolRaw(name, arguments_);
    if (!res.ok) {
      const err = new Error(res.text);
      err.category = res.category ?? "tool_error";
      throw err;
    }

    return res.text;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(taggedError("mcp client closed", "harness_error"));
    try {
      this.#rl.close();
    } catch {
      /* ignore */
    }
    try {
      this.#proc.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      this.#proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }

  async closeAsync(graceMs = 2000) {
    this.close();
    const settled = await Promise.race([
      this.#exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), graceMs)),
    ]);
    if (!settled) {
      try {
        this.#proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      await Promise.race([
        this.#exited,
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
  }
}
