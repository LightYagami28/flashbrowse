import { DUMP_ARMS } from "./observe.js";

export const VALID_ARMS = new Set(["a", ...DUMP_ARMS, "e"]);
export const MINIMAL_MCP_TOOLS = new Set(["browser_open", "browser_act"]);
export const DEFAULT_EXCLUDED_TOOLS = ["browser_evaluate"];

export const ARM_DESCRIPTIONS = {
  a: "live MCP session (compressed nested tree, stateful multi-turn)",
  e: "Playwright baseline (live page ariaSnapshot YAML + Playwright actions, stateful multi-turn)",
};

export function mapMcpToolsToOpenAi(
  mcpTools,
  {
    toolSet = "full",
    excludeTools = DEFAULT_EXCLUDED_TOOLS,
    strictExclusions = false,
  } = {},
) {
  if (toolSet !== "full" && toolSet !== "minimal") {
    throw new Error(`unknown --tool-set '${toolSet}' (expected minimal|full)`);
  }
  if (!Array.isArray(mcpTools)) {
    throw new Error("MCP tools/list did not return a tools array");
  }

  const definitions = new Map();
  for (const def of mcpTools) {
    if (!def || typeof def.name !== "string" || !def.name.trim()) {
      throw new Error("MCP tools/list contains a tool without a non-empty name");
    }
    if (definitions.has(def.name)) {
      throw new Error(`MCP tools/list contains duplicate tool '${def.name}'`);
    }
    definitions.set(def.name, def);
  }

  if (toolSet === "minimal") {
    const missing = [...MINIMAL_MCP_TOOLS].filter((name) => !definitions.has(name));
    if (missing.length > 0) {
      throw new Error(`MCP tools/list is missing minimal tools: ${missing.join(", ")}`);
    }
  }

  const excludes = excludeTools ?? [];
  if (!Array.isArray(excludes) || excludes.some((name) => typeof name !== "string")) {
    throw new Error("excluded tool names must be strings");
  }
  if (strictExclusions) {
    const unknown = excludes.filter((name) => !definitions.has(name));
    if (unknown.length > 0) {
      throw new Error(`cannot exclude unknown MCP tool(s): ${unknown.join(", ")}`);
    }
  }
  const excluded = new Set(excludes);
  const selected = [];
  for (const def of mcpTools) {
    const name = def.name;
    if (toolSet === "minimal" && !MINIMAL_MCP_TOOLS.has(name)) continue;
    if (excluded.has(name)) continue;

    const inputSchema = def.inputSchema ?? { type: "object", properties: {} };
    if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
      throw new Error(`MCP tool '${name}' has an invalid inputSchema`);
    }

    selected.push({
      type: "function",
      function: {
        name,
        description: def.description ?? "",
        parameters: inputSchema,
      },
    });
  }

  return {
    tools: selected,
    exposedToolNames: selected.map((t) => t.function.name),
    toolSchemaChars: JSON.stringify(selected).length,
  };
}

export function systemPromptForArm(arm, { maxTurns = 8 } = {}) {
  if (arm === "e") {
    return [
      "You control a browser via Playwright tools.",
      "The target page is already opened; its body ariaSnapshot YAML is in the user message.",
      "Target elements in playwright_act or playwright_fill_form using role+name, text name, or CSS selector.",
      "Do not invent numeric action_id integers; use Playwright locator fields.",
      "Use only the provided tools. When the goal is complete, reply with exactly: DONE",
    ].join("\n");
  }

  return [
    "You control a browser via flashbrowse MCP tools.",
    "The target page is already opened; its semantic action tree with numeric [id] handles is below.",
    "Pass those numeric action_id integers to browser_act or browser_fill_form, and use the provided wait/tabs/console/network tools when needed.",
    "Do not call browser_open again unless the task specifically asks for another URL.",
    "Use only the provided tools. When the goal is complete, reply with exactly: DONE",
  ].join("\n");
}

export function sanitizeAssistantMessage(message) {
  const out = {
    role: "assistant",
    content: message?.content ?? null,
  };
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    out.tool_calls = message.tool_calls;
  }

  return out;
}

export function parseToolArguments(rawArgs) {
  if (rawArgs == null) {
    return { ok: true, value: {} };
  }
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "tool arguments JSON must be an object" };
      }

      return { ok: true, value: parsed };
    } catch (err) {
      return { ok: false, error: `invalid JSON arguments: ${err.message}` };
    }
  }
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return { ok: true, value: rawArgs };
  }

  return { ok: false, error: "tool arguments must be an object or JSON string" };
}

export function resolveEffectiveMaxTurns(task, opts) {
  if (opts.maxTurnsExplicit) return opts.maxTurns;

  return task.max_turns ?? opts.maxTurns ?? 8;
}

export function validateArmConfiguration(opts, tasks) {
  if (!VALID_ARMS.has(opts.arm)) {
    throw new Error(
      `unknown --arm '${opts.arm}' (expected a|flat|b|c|d|e)`,
    );
  }
  if (opts.toolSet !== "full" && opts.toolSet !== "minimal") {
    throw new Error(
      `unknown --tool-set '${opts.toolSet}' (expected minimal|full)`,
    );
  }
  if (DUMP_ARMS.has(opts.arm)) {
    throw new Error(
      `arm '${opts.arm}' is observation-only because its CLI dump action IDs are not the live MCP session's action map; use eval/arm-sizes.mjs for dump observations and use arm 'a' or 'e' for task scores`,
    );
  }
}

export function classifyFailure({
  success,
  dryRun = false,
  fatalError = null,
  reachedMaxTurns = false,
  toolErrors = 0,
  scoreFailures = [],
  noToolCalls = false,
  noToolCallsDetail = null,
}) {
  if (success) {
    return { failure_category: null, failure_detail: null };
  }
  if (fatalError) {
    const msg = fatalError.message ?? String(fatalError);
    const cat =
      fatalError.category ??
      (/timeout|timed out|abort/i.test(msg) ? "timeout" : "harness_error");

    return { failure_category: cat, failure_detail: msg };
  }
  const detail = (scoreFailures ?? []).join("; ");
  // The runner sets `noToolCalls` only when the criteria already held without a
  // single tool call: such a row proves nothing about the tools, so it gets its
  // own category. A zero-tool-call row whose criteria failed is a real failure
  // and keeps its own category below. Dry runs never execute tools, so they get
  // `dry_run` instead of being lumped in with real grounding failures.
  if (noToolCalls) {
    return {
      failure_category: dryRun ? "dry_run" : "no_tool_calls",
      failure_detail: noToolCallsDetail ?? detail,
    };
  }
  if (dryRun) {
    return { failure_category: "dry_run", failure_detail: detail };
  }
  if (reachedMaxTurns) {
    return {
      failure_category: "max_turns",
      failure_detail: detail || "reached max_turns without DONE",
    };
  }
  if (toolErrors > 0) {
    return { failure_category: "tool_error", failure_detail: detail };
  }

  return { failure_category: "grounding", failure_detail: detail };
}

export function isDoneResponse(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return false;
  // Only a final line that is exactly DONE ends the episode. Prose such as
  // "Done with the header, now the footer" must keep the loop running.
  const lastLine =
    trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? "";

  return /^(?:\*\*|__)?done[.!]?(?:\*\*|__)?$/i.test(lastLine);
}

export async function runAgentLoop({
  task,
  arm,
  maxTurns,
  model,
  tools,
  initialObservation,
  executeTool,
  chatFn,
  refreshAfterTool = null,
}) {
  const initialContent = `Goal: ${task.goal}\n\nPage observation:\n${initialObservation}`;
  const messages = [
    { role: "system", content: systemPromptForArm(arm, { maxTurns }) },
    { role: "user", content: initialContent },
  ];

  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  const initialObservationChars = String(initialObservation ?? "").length;
  let observationChars = initialObservationChars;
  let done = false;
  const exposedToolNames = new Set(
    (tools ?? []).map((tool) => tool?.function?.name).filter(Boolean),
  );

  while (turns < maxTurns) {
    turns++;
    const { message, usage } = await chatFn(model, messages, tools);
    inputTokens += usage?.prompt_tokens ?? 0;
    outputTokens += usage?.completion_tokens ?? 0;

    const assistantMsg = sanitizeAssistantMessage(message);
    const hasCalls =
      Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0;

    if (hasCalls) {
      const callIds = new Set();
      for (const call of assistantMsg.tool_calls) {
        if (
          !call ||
          call.type !== "function" ||
          typeof call.id !== "string" ||
          !call.id.trim() ||
          callIds.has(call.id) ||
          typeof call.function?.name !== "string" ||
          !call.function.name.trim()
        ) {
          const err = new Error("model returned an invalid or duplicate tool-call id/name contract");
          err.category = "model_error";
          throw err;
        }
        callIds.add(call.id);
      }
    }

    // Push the assistant turn once before answering all tool calls in order.
    messages.push(assistantMsg);

    if (!hasCalls) {
      if (isDoneResponse(assistantMsg.content)) {
        done = true;
        break;
      }
      if (turns < maxTurns) {
        messages.push({
          role: "user",
          content: "Call a tool to continue, or reply with DONE if the goal is complete.",
        });
      }
      continue;
    }

    for (const call of assistantMsg.tool_calls) {
      toolCalls++;
      const parsed = parseToolArguments(call.function?.arguments);
      let content;
      if (!parsed.ok) {
        toolErrors++;
        content = `TOOL_ERROR: ${parsed.error}`;
      } else if (!exposedToolNames.has(call.function.name)) {
        toolErrors++;
        content = `TOOL_ERROR: '${call.function.name}' was not exposed for this run`;
      } else {
        let res;
        try {
          res = await executeTool(call.function?.name, parsed.value);
        } catch (err) {
          // Transport failures end the episode; a failed tool call is feedback.
          if (err?.category === "harness_error") throw err;
          res = { ok: false, text: err?.message ?? String(err) };
        }
        if (!res.ok) {
          toolErrors++;
          content = `TOOL_ERROR: ${res.text || "tool execution failed"}`;
        } else if (refreshAfterTool && turns < maxTurns) {
          content = await refreshAfterTool();
        } else {
          content = res.text ?? "";
        }
      }
      observationChars += String(content).length;
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content,
      });
    }
  }

  return {
    turns,
    inputTokens,
    outputTokens,
    toolCalls,
    toolErrors,
    initialObservationChars,
    observationChars,
    reachedMaxTurns: !done && turns >= maxTurns,
    messages,
  };
}
