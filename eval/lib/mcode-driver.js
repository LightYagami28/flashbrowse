/**
 * MiniMax Code agent driver for the eval agent route.
 *
 * The frontier model runs as a real agent: `mcode exec` starts one headless
 * session, the flashbrowse MCP tools arrive through the stdio bridge, and the
 * runner reads the JSONL stream to count steps, to detect tool use outside
 * flashbrowse, and to pick up token usage when the stream exposes it.
 */

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { finished } from "node:stream/promises";

export const DEFAULT_MODEL = "custom_provider:openai-codex/gpt-6-luna";
export const DEFAULT_EFFORT = "xhigh";
export const DEFAULT_MCP_SERVER_NAME = "flashbrowse-eval";
export const DEFAULT_TIMEOUT = "10m";
export const DEFAULT_MAX_STEPS = 60;

/**
 * The harness keeps browser_evaluate away from the model, so the agent must not
 * use it either: it would let the model satisfy a criterion without the tools.
 */
export const FORBIDDEN_AGENT_TOOLS = ["browser_evaluate"];

export function agentSystemPrompt() {
  return [
    "You control a browser via flashbrowse MCP tools.",
    "Open the target URL with browser_open first; it returns a semantic action tree with numeric [id] handles.",
    "Pass those numeric action_id integers to browser_act or browser_fill_form, and use the provided wait, tabs, console and network tools when needed.",
    "Do not call browser_open again unless the task specifically asks for another URL.",
    "Use only the flashbrowse MCP tools. Never use a shell, file, editor or any other tool, and never use browser_evaluate.",
    "Stop as soon as the goal is complete.",
    'Answer with exactly one JSON object and nothing else: {"done": true or false, "summary": "one sentence"}.',
    "Set done to true only when the goal is complete, and state in summary what you did and what you observed.",
  ].join("\n");
}

export function buildTaskPrompt(task, url) {
  return [
    `Goal: ${task.goal}`,
    "",
    `Target URL: ${url}`,
    "",
    "Open the URL with the flashbrowse MCP browser_open tool, then complete the goal with the flashbrowse MCP tools only.",
    "",
    'When you are finished, reply with only this JSON object: {"done": true or false, "summary": "one sentence"}.',
  ].join("\n");
}

export function verdictSchema() {
  return {
    type: "object",
    properties: {
      done: { type: "boolean" },
      summary: { type: "string" },
    },
    required: ["done", "summary"],
    additionalProperties: false,
  };
}

export function buildMcodeArgs({
  model,
  effort,
  mode,
  promptMode,
  permission,
  maxSteps,
  timeout,
  cwd,
  systemPromptPath,
  schemaPath,
  lastMessagePath,
  diagnosticsDir = null,
  outputSchema = false,
}) {
  const args = [
    "exec",
    "--model",
    model,
    "--effort",
    effort,
    "--advisor",
    "off",
    "--no-ptc",
    "--mode",
    mode,
    "--prompt-mode",
    promptMode,
    "--permission",
    permission,
    "--cwd",
    cwd,
    "--input",
    "-",
    "--input-format",
    "text",
    "--timeout",
    timeout,
    "--max-steps",
    String(maxSteps),
    "--output-format",
    "stream-json",
    "-o",
    lastMessagePath,
    "--system-prompt-file",
    systemPromptPath,
  ];
  // The Codex responses API rejects --output-schema, so the verdict is asked for
  // in the prompt and parsed from the final message unless a provider opts in.
  if (outputSchema && schemaPath) args.push("--output-schema", schemaPath);
  if (diagnosticsDir) args.push("--diagnostics-dir", diagnosticsDir);

  return args;
}

function isAssistantItem(node) {
  const type = String(node?.type ?? node?.event ?? "").toLowerCase();
  if (type.includes("agent_message") || type.includes("assistant")) return true;

  return String(node?.role ?? "").toLowerCase() === "assistant";
}

/**
 * Every assistant message an event carries, keyed so the item.started,
 * item.updated and item.completed deltas of one message count once.
 */
function assistantItemKeys(event, ordinal) {
  const keys = [];
  if (isAssistantItem(event)) {
    keys.push(typeof event.id === "string" ? event.id : `event:${ordinal}`);
  }
  for (const item of [event?.item, event?.msg]) {
    if (item && typeof item === "object" && isAssistantItem(item)) {
      keys.push(typeof item.id === "string" ? item.id : `item:${ordinal}`);
    }
  }

  return keys;
}

function toolCallName(node) {
  if (typeof node?.name === "string") return node.name;
  if (typeof node?.tool_name === "string") return node.tool_name;
  for (const key of ["toolCall", "tool_call", "function_call"]) {
    const call = node?.[key];
    if (call && typeof call === "object" && typeof call.name === "string") return call.name;
  }

  return null;
}

/**
 * Every tool call an event carries. `mcode` streams one call as item.started,
 * many item.updated deltas and item.completed, all sharing one toolCall id, so
 * the id identifies the call; an event without an id counts once per event.
 */
function collectToolCalls(event, ordinal) {
  const found = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);

      return;
    }
    const type = String(node.type ?? node.event ?? "").toLowerCase();
    const name = toolCallName(node);
    if (name && (type.includes("tool") || type.includes("function_call") || type.includes("mcp"))) {
      const call = node.toolCall ?? node.tool_call ?? node.function_call ?? null;
      const id = node.id ?? call?.id ?? null;
      found.push({ id: typeof id === "string" ? id : null, name, ordinal });
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(event, 0);

  return found;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractUsage(event) {
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 6) return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = visit(child, depth + 1);
        if (found) return found;
      }

      return null;
    }
    const input = numberOrNull(node.input_tokens ?? node.prompt_tokens ?? node.inputTokens);
    const output = numberOrNull(node.output_tokens ?? node.completion_tokens ?? node.outputTokens);
    if (input !== null || output !== null) {
      return { input: input ?? 0, output: output ?? 0 };
    }
    for (const value of Object.values(node)) {
      const found = visit(value, depth + 1);
      if (found) return found;
    }

    return null;
  };

  return visit(event, 0);
}

/**
 * Read the mcode stream tolerantly: the event schema is the CLI's, not ours, so
 * every field is optional and a missing usage block is reported as null instead
 * of being estimated.
 */
export function parseMcodeStream(text) {
  const events = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      /* not a JSON event line */
    }
  }

  const toolNames = [];
  const seenToolCalls = new Set();
  const seenMessages = new Set();
  const types = new Set();
  let steps = 0;
  let model = null;
  let effort = null;
  let maxInput = 0;
  let maxOutput = 0;
  let usageEvents = 0;
  let usageIncludesCacheRead = null;

  for (const [ordinal, event] of events.entries()) {
    const type =
      typeof event?.type === "string"
        ? event.type
        : typeof event?.event === "string"
          ? event.event
          : null;
    if (type) types.add(type);
    if (model === null && typeof event?.model === "string") model = event.model;
    if (effort === null && typeof event?.effort === "string") effort = event.effort;
    for (const key of assistantItemKeys(event, ordinal)) {
      if (seenMessages.has(key)) continue;
      seenMessages.add(key);
      steps++;
    }
    for (const call of collectToolCalls(event, ordinal)) {
      const key = call.id ?? `event:${call.ordinal}:${call.name}`;
      if (seenToolCalls.has(key)) continue;
      seenToolCalls.add(key);
      toolNames.push(call.name);
    }
    const usage = extractUsage(event);
    if (usage) {
      usageEvents++;
      maxInput = Math.max(maxInput, usage.input);
      maxOutput = Math.max(maxOutput, usage.output);
    }
    if (typeof event?.usageTotalIncludesCacheRead === "boolean") {
      usageIncludesCacheRead = event.usageTotalIncludesCacheRead;
    }
  }

  return {
    eventCount: events.length,
    eventTypes: [...types].sort(),
    steps,
    toolNames,
    model,
    effort,
    usage: usageEvents > 0 ? { input: maxInput, output: maxOutput, events: usageEvents } : null,
    usageIncludesCacheRead,
  };
}

/**
 * A tool name belongs to flashbrowse when its last segment is an exposed MCP
 * tool name, or a browser_* tool when the tool list could not be read.
 */
export function isFlashbrowseToolName(name, exposedToolNames = []) {
  const raw = String(name ?? "");
  if (!raw) return false;
  const segments = raw.split(/__|\./).filter(Boolean);
  const tail = segments.at(-1) ?? raw;
  if (exposedToolNames.includes(tail)) return true;

  return /^browser_/u.test(tail);
}

/**
 * Read the agent's verdict from its final message. The Codex responses API
 * rejects --output-schema, so the verdict arrives as text: accept a bare JSON
 * object, a fenced block, or an object embedded in prose.
 */
export function parseVerdictMessage(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed);
  if (fenced) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          done: typeof parsed.done === "boolean" ? parsed.done : null,
          summary: typeof parsed.summary === "string" ? parsed.summary : null,
        };
      }
    } catch {
      /* try the next candidate */
    }
  }

  return { done: null, summary: trimmed.slice(0, 500) };
}

export async function runMcodeAgent({
  mcodePath,
  args,
  prompt,
  cwd,
  stdoutPath,
  stderrPath,
  hardTimeoutMs,
  env = {},
}) {
  const child = spawn(mcodePath, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const stdout = createWriteStream(stdoutPath);
  const stderr = createWriteStream(stderrPath);
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  child.stdin.on("error", () => {
    /* the agent may close stdin before the prompt is fully written */
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      /* process already gone */
    }
  }, hardTimeoutMs);

  child.stdin.end(prompt);
  const exit = await new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal, error: null }));
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
  });
  clearTimeout(timer);
  await Promise.allSettled([finished(stdout), finished(stderr)]);

  return {
    exitCode: exit.code ?? null,
    signal: exit.signal ?? null,
    spawnError: exit.error ?? null,
    timedOut,
  };
}
