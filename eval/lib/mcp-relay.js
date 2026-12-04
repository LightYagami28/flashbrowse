/**
 * Runner-owned flashbrowse MCP server with a local relay socket.
 *
 * The agent route needs two clients on one MCP session: the agent, which reaches
 * the server through the stdio bridge, and the runner, which scores the live
 * page after the agent exits. MCP stdio has a single client, so this module owns
 * the server process and multiplexes newline-delimited JSON-RPC over a UNIX
 * socket. Request ids are rewritten so the agent's ids and the runner's ids
 * cannot collide.
 */

import { spawn } from "node:child_process";
import { unlink } from "node:fs/promises";
import net from "node:net";
import readline from "node:readline";

function taggedError(message, category, extra = {}) {
  const err = new Error(message);
  err.category = category;
  Object.assign(err, extra);

  return err;
}

function resultText(result) {
  return (
    result?.content?.find((c) => c.type === "text")?.text ??
    result?.content?.[0]?.text ??
    ""
  );
}

export class McpRelay {
  #binary;
  #args;
  #socketPath;
  #env;
  #proc = null;
  #server = null;
  #clients = new Set();
  #pending = new Map();
  #nextId = 1;
  #closed = false;
  #exitError = null;
  #exited;
  #resolveExited;
  #clientConnections = 0;
  #stats = {
    toolCalls: 0,
    toolNames: [],
    toolErrors: 0,
    initialObservationChars: 0,
    observationChars: 0,
  };

  constructor({ binary, args = ["mcp"], socketPath, env = {} }) {
    this.#binary = binary;
    this.#args = args;
    this.#socketPath = socketPath;
    this.#env = env;
    this.#exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
  }

  /** Tool traffic from the agent only; the runner's own calls are excluded. */
  get stats() {
    return { ...this.#stats, toolNames: [...this.#stats.toolNames] };
  }

  get clientConnections() {
    return this.#clientConnections;
  }

  get exited() {
    return this.#exited;
  }

  async start() {
    await unlink(this.#socketPath).catch(() => {});
    this.#proc = spawn(this.#binary, this.#args, {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, ...this.#env },
    });
    readline
      .createInterface({ input: this.#proc.stdout })
      .on("line", (line) => this.#onServerLine(line));
    this.#proc.stdin.on("error", (err) => {
      if (!this.#closed) {
        this.#failAll(taggedError(`mcp stdin error: ${err.message}`, "harness_error"));
      }
    });
    this.#proc.on("error", (err) => {
      this.#failAll(
        taggedError(
          `failed to spawn mcp server (${this.#binary}): ${err.message}`,
          "harness_error",
        ),
      );
      this.#resolveExited();
    });
    this.#proc.on("exit", (code, signal) => {
      this.#resolveExited();
      if (this.#closed) return;
      const why = signal ? `signal ${signal}` : `code ${code}`;
      this.#failAll(taggedError(`mcp server exited unexpectedly (${why})`, "harness_error"));
    });

    this.#server = net.createServer((socket) => this.#onClient(socket));
    await new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.#socketPath, () => {
        this.#server.removeListener("error", reject);
        resolve();
      });
    });
  }

  request(method, params, { timeoutMs = 120_000 } = {}) {
    if (this.#closed) {
      return Promise.reject(taggedError("mcp relay is closed", "harness_error"));
    }
    if (this.#exitError) return Promise.reject(this.#exitError);

    const relayId = `r${this.#nextId++}`;
    const frame = JSON.stringify({ jsonrpc: "2.0", id: relayId, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.has(relayId)) return;
        this.#pending.delete(relayId);
        reject(
          taggedError(`mcp request '${method}' timed out after ${timeoutMs}ms`, "timeout"),
        );
      }, timeoutMs);
      this.#pending.set(relayId, {
        owner: null,
        originalId: null,
        isToolCall: false,
        toolName: null,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#writeToServer(frame);
    });
  }

  async listTools() {
    const result = await this.request("tools/list", {});

    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callToolRaw(name, arguments_ = {}) {
    let result;
    try {
      result = await this.request("tools/call", { name, arguments: arguments_ });
    } catch (err) {
      if (err?.rpcError || err?.category === "timeout") {
        return { ok: false, text: err.message, isError: true, category: "tool_error" };
      }
      if (err?.code === -32602 || err?.code === -32601) {
        return { ok: false, text: err.message, isError: true, category: "tool_error" };
      }
      throw err;
    }

    const text = resultText(result);
    if (result?.isError) {
      return { ok: false, text: text || "tool error", isError: true, category: "tool_error" };
    }

    return { ok: true, text, isError: false, category: null };
  }

  /** Same contract as eval/lib/mcp.js, so checkSuccessMcp can score this session. */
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
    this.#failAll(taggedError("mcp relay closed", "harness_error"));
    for (const socket of this.#clients) {
      try {
        socket.destroy();
      } catch {
        /* client already gone */
      }
    }
    this.#clients.clear();
    try {
      this.#server?.close();
    } catch {
      /* server already closed */
    }
    try {
      this.#proc?.stdin.end();
    } catch {
      /* stdin already closed */
    }
    try {
      this.#proc?.kill("SIGTERM");
    } catch {
      /* process already gone */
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
        this.#proc?.kill("SIGKILL");
      } catch {
        /* process already gone */
      }
      await Promise.race([
        this.#exited,
        new Promise((resolve) => setTimeout(() => resolve(true), 500)),
      ]);
    }
    await unlink(this.#socketPath).catch(() => {});
  }

  #onClient(socket) {
    this.#clients.add(socket);
    this.#clientConnections++;
    const rl = readline.createInterface({ input: socket });
    rl.on("line", (line) => this.#onClientLine(socket, line));
    socket.on("close", () => {
      this.#clients.delete(socket);
      rl.close();
    });
    socket.on("error", () => {
      this.#clients.delete(socket);
    });
  }

  #onClientLine(socket, line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // A response to a server-initiated request, or a notification, goes through
    // untouched: only client requests get a rewritten id.
    if (msg.method === undefined || msg.id === undefined || msg.id === null) {
      this.#writeToServer(line);

      return;
    }

    const relayId = `r${this.#nextId++}`;
    const isToolCall = msg.method === "tools/call";
    const toolName = isToolCall ? (msg.params?.name ?? null) : null;
    this.#pending.set(relayId, {
      owner: socket,
      originalId: msg.id,
      isToolCall,
      toolName,
      resolve: null,
      reject: null,
    });
    if (isToolCall) {
      this.#stats.toolCalls++;
      this.#stats.toolNames.push(String(toolName));
    }
    this.#writeToServer(JSON.stringify({ ...msg, id: relayId }));
  }

  #onServerLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.id === undefined || msg.id === null) {
      for (const socket of this.#clients) this.#writeToClient(socket, line);

      return;
    }

    const entry = this.#pending.get(msg.id);
    if (!entry) {
      // A server-initiated request: pass it to the agent unchanged.
      for (const socket of this.#clients) this.#writeToClient(socket, line);

      return;
    }
    this.#pending.delete(msg.id);
    if (entry.isToolCall) this.#recordToolResult(entry, msg);

    if (entry.owner === null) {
      if (msg.error) {
        entry.reject(
          taggedError(msg.error.message ?? JSON.stringify(msg.error), "harness_error", {
            code: msg.error.code,
            rpcError: true,
          }),
        );
      } else {
        entry.resolve(msg.result);
      }

      return;
    }

    this.#writeToClient(entry.owner, JSON.stringify({ ...msg, id: entry.originalId }));
  }

  #recordToolResult(entry, msg) {
    const result = msg.result;
    const text = String(resultText(result));
    if (msg.error || result?.isError) this.#stats.toolErrors++;
    this.#stats.observationChars += text.length;
    if (this.#stats.initialObservationChars === 0 && entry.toolName === "browser_open") {
      this.#stats.initialObservationChars = text.length;
    }
  }

  #writeToServer(line) {
    if (this.#closed) return;
    try {
      this.#proc.stdin.write(`${line}\n`);
    } catch (err) {
      this.#failAll(taggedError(`mcp stdin write failed: ${err.message}`, "harness_error"));
    }
  }

  #writeToClient(socket, line) {
    if (socket.destroyed) return;
    try {
      socket.write(`${line}\n`);
    } catch {
      /* client already gone */
    }
  }

  #failAll(err) {
    if (!this.#exitError) this.#exitError = err;
    for (const [id, entry] of this.#pending.entries()) {
      this.#pending.delete(id);
      if (entry.owner === null && entry.reject) entry.reject(err);
    }
  }
}
