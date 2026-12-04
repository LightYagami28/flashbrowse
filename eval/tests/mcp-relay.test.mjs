import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildMcodeArgs,
  isFlashbrowseToolName,
  parseMcodeStream,
  parseVerdictMessage,
} from "../lib/mcode-driver.js";
import { McpRelay } from "../lib/mcp-relay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.join(__dirname, "..", "lib", "mcode-mcp-bridge.mjs");

/** A minimal MCP server: enough of the protocol to exercise the relay. */
const FAKE_SERVER = `
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let index = buffer.indexOf("\\n");
  while (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
    index = buffer.indexOf("\\n");
  }
});

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function handle(msg) {
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "0" } } });
    return;
  }
  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "browser_open", description: "open", inputSchema: { type: "object" } }] } });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    if (name === "browser_open") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "TREE" }] } });
      return;
    }
    if (name === "browser_evaluate") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "true" }] } });
      return;
    }
    if (name === "boom") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "bad" }], isError: true } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
    return;
  }
  if (msg.id !== undefined && msg.id !== null) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
}
`;

function connectClient(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const buffered = [];
    const waiters = [];
    readline.createInterface({ input: socket }).on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else buffered.push(msg);
    });
    socket.once("connect", () =>
      resolve({
        send: (msg) => socket.write(`${JSON.stringify(msg)}\n`),
        next: () =>
          buffered.length > 0
            ? Promise.resolve(buffered.shift())
            : new Promise((resolveNext) => waiters.push(resolveNext)),
        close: () => socket.end(),
      }),
    );
    socket.once("error", reject);
  });
}

async function withRelay(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fb-relay-test-"));
  const socketPath = path.join(dir, "relay.sock");
  const relay = new McpRelay({
    binary: process.execPath,
    args: ["-e", FAKE_SERVER],
    socketPath,
  });
  await relay.start();
  try {
    await run({ relay, socketPath });
  } finally {
    await relay.closeAsync();
    await rm(dir, { recursive: true, force: true });
  }
}

test("relays agent traffic, rewrites ids, and keeps runner calls out of the agent stats", async () => {
  await withRelay(async ({ relay, socketPath }) => {
    const client = await connectClient(socketPath);
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      const init = await client.next();
      assert.equal(init.id, 1);
      assert.equal(init.result.serverInfo.name, "fake");

      client.send({
        jsonrpc: "2.0",
        id: "abc",
        method: "tools/call",
        params: { name: "browser_open", arguments: { url: "http://example.test" } },
      });
      const opened = await client.next();
      assert.equal(opened.id, "abc");
      assert.equal(opened.result.content[0].text, "TREE");

      // The runner scores the same live session.
      assert.equal(await relay.callTool("browser_evaluate", { expression: "true" }), "true");
      assert.deepEqual(
        (await relay.listTools()).map((tool) => tool.name),
        ["browser_open"],
      );

      const stats = relay.stats;
      assert.equal(stats.toolCalls, 1);
      assert.deepEqual(stats.toolNames, ["browser_open"]);
      assert.equal(stats.toolErrors, 0);
      assert.equal(stats.initialObservationChars, 4);
      assert.equal(stats.observationChars, 4);

      client.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boom" } });
      const boom = await client.next();
      assert.equal(boom.result.isError, true);
      assert.equal(relay.stats.toolErrors, 1);

      const unknown = await relay.callToolRaw("nope", {});
      assert.equal(unknown.ok, false);
    } finally {
      client.close();
    }
  });
});

test("the stdio bridge forwards agent JSON-RPC to the relay", async () => {
  await withRelay(async ({ relay, socketPath }) => {
    const bridge = spawn(process.execPath, [bridgePath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FLASHBROWSE_MCP_RELAY_SOCKET: socketPath },
    });
    try {
      const lines = readline.createInterface({ input: bridge.stdout });
      const first = new Promise((resolve) => lines.once("line", resolve));
      bridge.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })}\n`,
      );
      const response = JSON.parse(await first);
      assert.equal(response.id, 7);
      assert.equal(response.result.serverInfo.name, "fake");
      assert.equal(relay.clientConnections, 1);
    } finally {
      bridge.stdin.end();
      bridge.kill("SIGTERM");
    }
  });
});

test("closing the relay removes its socket", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fb-relay-close-"));
  const socketPath = path.join(dir, "relay.sock");
  const relay = new McpRelay({
    binary: process.execPath,
    args: ["-e", FAKE_SERVER],
    socketPath,
  });
  await relay.start();
  await stat(socketPath);
  await relay.closeAsync();
  await assert.rejects(stat(socketPath));
  await rm(dir, { recursive: true, force: true });
});

test("stream parsing counts steps, tool names and usage", () => {
  const stream = [
    JSON.stringify({ type: "assistant", model: "gpt-6-luna", effort: "xhigh" }),
    JSON.stringify({ type: "tool_call", name: "mcp__flashbrowse-eval__browser_open" }),
    JSON.stringify({ type: "tool_call", name: "bash" }),
    JSON.stringify({ type: "token_count", usage: { input_tokens: 120, output_tokens: 30 } }),
    "not json",
  ].join("\n");

  const parsed = parseMcodeStream(stream);
  assert.equal(parsed.steps, 1);
  assert.deepEqual(parsed.toolNames, ["mcp__flashbrowse-eval__browser_open", "bash"]);
  assert.equal(parsed.model, "gpt-6-luna");
  assert.equal(parsed.effort, "xhigh");
  assert.deepEqual(parsed.usage, { input: 120, output: 30, events: 1 });
  assert.equal(parseMcodeStream("").usage, null);

  assert.equal(isFlashbrowseToolName("mcp__flashbrowse-eval__browser_open", ["browser_open"]), true);
  assert.equal(isFlashbrowseToolName("browser_act", []), true);
  assert.equal(isFlashbrowseToolName("bash", ["browser_open"]), false);
  assert.equal(isFlashbrowseToolName("", ["browser_open"]), false);
});

test("stream parsing reads the real mcode item events once each", () => {
  const stream = [
    JSON.stringify({ type: "item.started", item: { id: "m1:message", type: "agent_message", contentDelta: "I" } }),
    JSON.stringify({ type: "item.updated", item: { id: "m1:message", type: "agent_message", contentDelta: " will look" } }),
    JSON.stringify({
      type: "item.started",
      item: { id: "call_1", type: "tool_call", toolCall: { id: "call_1", name: "mcp__flashbrowse-eval__browser_open", status: 4 } },
    }),
    JSON.stringify({
      type: "item.updated",
      item: { id: "call_1", type: "tool_call", toolCall: { id: "call_1", name: "mcp__flashbrowse-eval__browser_open", status: 4 } },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "call_1",
        type: "tool_call",
        toolCall: { id: "call_1", name: "mcp__flashbrowse-eval__browser_open", status: 2, input: { url: "http://x" } },
      },
    }),
    JSON.stringify({ type: "item.completed", item: { id: "m1:message", type: "agent_message", content: "done" } }),
    JSON.stringify({ type: "item.completed", item: { id: "m2:message", type: "agent_message", content: "final" } }),
    JSON.stringify({ type: "item.completed", item: { id: "call_2", type: "tool_call", toolCall: { id: "call_2", name: "bash" } } }),
    JSON.stringify({
      type: "turn.completed",
      model: { providerId: "openai-codex", modelId: "gpt-6-luna" },
      usage: { inputTokens: 22269, outputTokens: 130, totalTokens: 22399 },
      usageTotalIncludesCacheRead: true,
    }),
  ].join("\n");

  const parsed = parseMcodeStream(stream);
  assert.equal(parsed.steps, 2);
  assert.deepEqual(parsed.toolNames, ["mcp__flashbrowse-eval__browser_open", "bash"]);
  assert.deepEqual(parsed.usage, { input: 22269, output: 130, events: 1 });
  assert.equal(parsed.usageIncludesCacheRead, true);
  assert.equal(isFlashbrowseToolName(parsed.toolNames[0], ["browser_open"]), true);
  assert.equal(isFlashbrowseToolName(parsed.toolNames[1], ["browser_open"]), false);
});

test("the verdict is parsed from the final message without a schema", () => {
  assert.deepEqual(parseVerdictMessage('{"done":true,"summary":"read the page"}'), {
    done: true,
    summary: "read the page",
  });
  assert.deepEqual(parseVerdictMessage('```json\n{"done":false,"summary":"blocked"}\n```'), {
    done: false,
    summary: "blocked",
  });
  assert.deepEqual(parseVerdictMessage('Done. {"done":true,"summary":"counted 3 links"}'), {
    done: true,
    summary: "counted 3 links",
  });
  assert.deepEqual(parseVerdictMessage('{"summary":"no done field"}'), {
    done: null,
    summary: "no done field",
  });
  assert.deepEqual(parseVerdictMessage("plain prose answer"), {
    done: null,
    summary: "plain prose answer",
  });
  assert.equal(parseVerdictMessage(""), null);
  assert.equal(parseVerdictMessage(null), null);
});

test("output schema is opt-in because the Codex responses API rejects it", () => {
  const base = {
    model: "custom_provider:openai-codex/gpt-6-luna",
    effort: "xhigh",
    mode: "standard",
    promptMode: "work",
    permission: "full",
    maxSteps: 60,
    timeout: "10m",
    cwd: "/tmp",
    systemPromptPath: "/tmp/system-prompt.txt",
    schemaPath: "/tmp/verdict.schema.json",
    lastMessagePath: "/tmp/last-message.json",
  };
  const withoutSchema = buildMcodeArgs(base);
  assert.equal(withoutSchema.includes("--output-schema"), false);
  assert.equal(withoutSchema.includes("--output-format"), true);

  const withSchema = buildMcodeArgs({ ...base, outputSchema: true });
  assert.equal(withSchema[withSchema.indexOf("--output-schema") + 1], "/tmp/verdict.schema.json");
});
