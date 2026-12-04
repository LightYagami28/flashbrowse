/**
 * Chat completions for task eval: OpenAI or any OpenAI-compatible API
 * (OpenRouter via OPENROUTER_API_KEY).
 */

function apiKey() {
  const key =
    process.env.OPENROUTER_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    const err = new Error(
      "Set OPENROUTER_API_KEY or OPENAI_API_KEY for agent runs (or use --dry-run)",
    );
    err.category = "harness_error";
    throw err;
  }

  return key;
}

function baseUrl() {
  if (process.env.LLM_BASE_URL?.trim()) {
    return process.env.LLM_BASE_URL.trim().replace(/\/$/, "");
  }
  if (process.env.OPENROUTER_API_KEY?.trim()) {
    return "https://openrouter.ai/api/v1";
  }

  return "https://api.openai.com/v1";
}

/**
 * Where this run's completions come from.
 *
 * Recorded in every artifact: a run against a local fake endpoint is not
 * comparable to a live one, and `model` alone does not say which it was.
 */
export function llmProvenance() {
  const url = baseUrl();
  const provider = process.env.LLM_BASE_URL?.trim()
    ? "custom"
    : process.env.OPENROUTER_API_KEY?.trim()
      ? "openrouter"
      : "openai";
  // `llm_live` means a hosted provider key was present, so a completion could
  // actually have been requested. A custom base URL may be a local fake, and no
  // key at all means nothing was ever sent, so neither counts as live.
  const hasKey = Boolean(
    process.env.OPENROUTER_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim(),
  );
  const knownLive = provider !== "custom" && hasKey;

  return { llm_provider: provider, llm_base_url: url, llm_live: knownLive };
}

export function defaultModel() {
  return (
    process.env.OPENROUTER_MODEL?.trim() ||
    process.env.OPENAI_MODEL?.trim() ||
    (process.env.OPENROUTER_API_KEY?.trim()
      ? "nvidia/nemotron-3.5-super-vl:free"
      : "gpt-4o-mini")
  );
}

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into ms.
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue == null) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;

  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(60_000, Math.round(asSeconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - nowMs;

    return Math.min(60_000, Math.max(0, Math.round(delta)));
  }

  return null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorMessage(rawText, body) {
  if (body && typeof body === "object") {
    if (body.error?.message) return String(body.error.message);
    if (typeof body.error === "string") return body.error;
    if (body.message) return String(body.message);
  }
  const snippet = String(rawText ?? "").replace(/\s+/g, " ").trim();

  return snippet.slice(0, 300) || "empty error response";
}

function retryDelayMs(attempt, retryAfterHeader, baseDelayMs, maxDelayMs) {
  const parsed = parseRetryAfterMs(retryAfterHeader);
  if (parsed != null) return parsed;
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(exp * 0.25)));

  return Math.min(maxDelayMs, exp + jitter);
}

export async function chat(model, messages, tools, options = {}) {
  const {
    maxRetries = 5,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    timeoutMs = 90_000,
    fetchImpl = fetch,
    sleepImpl = defaultSleep,
  } = options;

  const key = apiKey();
  const url = `${baseUrl()}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  if (process.env.OPENROUTER_API_KEY?.trim()) {
    headers["HTTP-Referer"] =
      process.env.OPENROUTER_HTTP_REFERER ?? "https://github.com/flashbrowse";
    headers["X-Title"] = process.env.OPENROUTER_X_TITLE ?? "flashbrowse-eval";
  }

  const payload = JSON.stringify({
    model,
    temperature: 0,
    messages,
    tools,
  });

  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });

      const rawText = await res.text();
      let body = null;
      if (rawText) {
        try {
          body = JSON.parse(rawText);
        } catch {
          body = null;
        }
      }

      if (!res.ok) {
        const retryable =
          res.status === 429 ||
          res.status === 408 ||
          (res.status >= 500 && res.status < 600);
        const msg = extractErrorMessage(rawText, body);
        const err = new Error(`HTTP ${res.status}: ${msg}`);
        err.category = "model_error";
        err.status = res.status;
        err.retryable = retryable;

        if (retryable && attempt < maxRetries) {
          lastError = err;
          const waitMs = retryDelayMs(
            attempt,
            res.headers?.get?.("retry-after"),
            baseDelayMs,
            maxDelayMs,
          );
          await sleepImpl(waitMs);
          continue;
        }
        throw err;
      }

      const message = body?.choices?.[0]?.message;
      if (!message || typeof message !== "object") {
        if (body?.error) {
          const code = Number(body.error?.code ?? 0);
          const retryable =
            code === 429 || code === 408 || (code >= 500 && code < 600);
          const err = new Error(
            `API error ${code || "unknown"}: ${extractErrorMessage(rawText, body)}`,
          );
          err.category = "model_error";
          if (code > 0) err.status = code;
          err.retryable = retryable;
          if (retryable && attempt < maxRetries) {
            lastError = err;
            const waitMs = retryDelayMs(
              attempt,
              res.headers?.get?.("retry-after"),
              baseDelayMs,
              maxDelayMs,
            );
            await sleepImpl(waitMs);
            continue;
          }
          throw err;
        }

        const err = new Error(
          `invalid completion payload: ${extractErrorMessage(rawText, body)}`,
        );
        err.category = "model_error";
        err.retryable = false;
        throw err;
      }

      return {
        message,
        usage: body.usage ?? {},
      };
    } catch (err) {
      if (err?.retryable === false) {
        throw err;
      }
      const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      if (!err.category) {
        err.category = isTimeout ? "timeout" : "model_error";
      }
      lastError = err;

      if (attempt < maxRetries) {
        const waitMs = retryDelayMs(attempt, null, baseDelayMs, maxDelayMs);
        await sleepImpl(waitMs);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("chat request failed");
}
