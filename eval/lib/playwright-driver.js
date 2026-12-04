import { chromium } from "playwright";

// Arm E's per-action budget for locator actions. Arm A gets the MCP client's
// 120s `tools/call` budget, so this value is recorded in every artifact and can
// be raised with `--playwright-action-timeout-ms` when the arms need comparable
// budgets. Note that `playwright_open` and `playwright_wait_for` clamp their own
// timeouts to 30s, so this is not the only budget Arm E runs under.
let actionTimeoutMs = 10_000;

/**
 * Validate a `--playwright-action-timeout-ms` value.
 *
 * Throws instead of ignoring bad input: a silently dropped value would run at
 * the default while the artifact recorded the number the operator asked for.
 */
export function parseActionTimeoutMs(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `--playwright-action-timeout-ms needs a positive number of milliseconds, got ${JSON.stringify(raw)}`,
    );
  }

  return Math.round(value);
}

export function setPlaywrightActionTimeout(ms) {
  actionTimeoutMs = parseActionTimeoutMs(ms);
}

export function playwrightActionTimeoutMs() {
  return actionTimeoutMs;
}

function toolErr(text) {
  return { ok: false, text, isError: true, category: "tool_error" };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function validatePlaywrightUrl(raw) {
  if (typeof raw !== "string") {
    return { ok: false, error: "missing required 'url'" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "url must not be empty" };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "url contains control characters" };
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:") ||
    lower === "about:blank"
  ) {
    return { ok: true, url: trimmed };
  }

  return {
    ok: false,
    error: `url scheme not allowed (allowed: http, https, data, about:blank): ${trimmed}`,
  };
}

function locatorTargetProperties() {
  return {
    role: {
      type: "string",
      description: "ARIA role for getByRole (e.g. button, link, textbox, combobox, checkbox, tab)",
    },
    name: {
      type: "string",
      description: "Accessible name (with role) or visible text (without role)",
    },
    selector: {
      type: "string",
      description: "CSS or Playwright selector fallback when role/name is ambiguous",
    },
    exact: {
      type: "boolean",
      default: false,
      description: "Whether name/text matching should be exact",
    },
    nth: {
      type: "integer",
      minimum: 0,
      description: "Zero-based index when multiple elements match",
    },
  };
}

/**
 * Live Playwright browser baseline for Arm E.
 * Holds one browser, context, and page list per task trajectory.
 */
export class PlaywrightDriver {
  #browser = null;
  #context = null;
  #pages = [];
  #registeredPages = new WeakSet();
  #activePage = null;
  #consoleEntries = [];
  #networkEntries = [];
  #inflightReqs = new Set();
  #dialogHandler = null;
  #pendingDialogPromise = null;
  #closed = false;

  async launch() {
    this.#browser = await chromium.launch({ headless: true });
    this.#context = await this.#browser.newContext();
    this.#context.on("page", (popup) => {
      this.#registerPage(popup, true);
    });
    const page = await this.#context.newPage();
    this.#registerPage(page, true);
  }

  #registerPage(page, focus = true) {
    if (!this.#pages.includes(page)) {
      this.#pages.push(page);
    }
    if (focus) {
      this.#activePage = page;
    }
    if (this.#registeredPages.has(page)) {
      return;
    }
    this.#registeredPages.add(page);

    const pageReqs = new Set();
    const finishReq = (req) => {
      pageReqs.delete(req);
      this.#inflightReqs.delete(req);
    };

    page.on("request", (req) => {
      pageReqs.add(req);
      this.#inflightReqs.add(req);
    });
    page.on("requestfinished", finishReq);
    page.on("console", (msg) => {
      this.#consoleEntries.push({
        level: msg.type(),
        text: msg.text(),
      });
    });
    page.on("pageerror", (err) => {
      this.#consoleEntries.push({
        level: "exception",
        text: err?.message ?? String(err),
      });
    });
    page.on("response", (res) => {
      const status = res.status();
      this.#networkEntries.push({
        url: res.url(),
        status,
        method: res.request().method(),
        failed: status >= 400,
      });
    });
    page.on("requestfailed", (req) => {
      finishReq(req);
      this.#networkEntries.push({
        url: req.url(),
        status: 0,
        method: req.method(),
        error: req.failure()?.errorText ?? "failed",
        failed: true,
      });
    });
    page.on("dialog", (dialog) => {
      const handler = this.#dialogHandler;
      const promise = handler
        ? handler(dialog)
        : dialog.dismiss().catch(() => {});
      this.#pendingDialogPromise = promise;
    });
    page.on("close", () => {
      for (const req of pageReqs) {
        this.#inflightReqs.delete(req);
      }
      pageReqs.clear();
      this.#pages = this.#pages.filter((p) => p !== page && !p.isClosed());
      if (this.#activePage === page) {
        this.#activePage = this.#pages[this.#pages.length - 1] ?? null;
      }
    });
  }

  browserVersion() {
    return this.#browser?.version() ?? "unknown";
  }

  chromiumExecutablePath() {
    return chromium.executablePath();
  }

  async ensureActivePage() {
    if (this.#activePage && !this.#activePage.isClosed()) {
      return this.#activePage;
    }
    const open = this.#pages.find((p) => !p.isClosed()) ?? null;
    if (open) {
      this.#activePage = open;

      return open;
    }
    if (!this.#context) {
      const err = new Error("playwright session has no browser context");
      err.category = "harness_error";
      throw err;
    }
    const page = await this.#context.newPage();
    this.#registerPage(page, true);

    return page;
  }

  activePage() {
    if (!this.#activePage || this.#activePage.isClosed()) {
      const open = this.#pages.find((p) => !p.isClosed()) ?? null;
      this.#activePage = open;
    }
    if (!this.#activePage) {
      const err = new Error("playwright session has no active page");
      err.category = "harness_error";
      throw err;
    }

    return this.#activePage;
  }

  async snapshot() {
    const page = this.activePage();
    const title = await page.title().catch(() => "");
    const url = page.url();
    const yaml = await page.locator("body").ariaSnapshot({
      timeout: actionTimeoutMs,
    });

    return `Title: ${title}\nURL: ${url}\n---\n${yaml}`;
  }

  toolDefinitions({ toolSet = "full", excludeTools = [], strictExclusions = false } = {}) {
    if (toolSet !== "full" && toolSet !== "minimal") {
      throw new Error(`unknown --tool-set '${toolSet}' (expected minimal|full)`);
    }
    const targetProps = locatorTargetProperties();
    const all = [
      {
        type: "function",
        function: {
          name: "playwright_open",
          description: "Navigate the active Playwright page to a URL and return body ariaSnapshot YAML.",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string", description: "Target HTTP(S) URL" },
            },
            required: ["url"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_act",
          description:
            "Perform click, double_click, right_click, drag_and_drop, fill, select, hover, press_key, or scroll on a Playwright locator (target by role+name, text name, or CSS selector).",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: [
                  "click",
                  "double_click",
                  "right_click",
                  "drag_and_drop",
                  "fill",
                  "select",
                  "hover",
                  "press_key",
                  "scroll",
                ],
              },
              ...targetProps,
              value: {
                type: "string",
                description:
                  "Text for fill, option label/value for select, key/chord for press_key, or direction (up/down/left/right) for scroll",
              },
              amount: {
                type: "number",
                description: "Scroll distance in pixels (default 300)",
              },
              target_role: { type: "string", description: "Destination role for drag_and_drop" },
              target_name: { type: "string", description: "Destination accessible name for drag_and_drop" },
              target_selector: { type: "string", description: "Destination CSS selector for drag_and_drop" },
              dialog_action: {
                type: "string",
                enum: ["accept", "dismiss"],
                description: "Disposition for a JS alert/confirm/prompt opened by this action",
              },
              prompt_text: {
                type: "string",
                description: "Text supplied when accepting a JS prompt dialog",
              },
            },
            required: ["action"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_fill_form",
          description: "Fill multiple form fields sequentially using role/name/selector locators and return the updated ariaSnapshot.",
          parameters: {
            type: "object",
            properties: {
              fields: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    ...targetProps,
                    value: { type: "string" },
                  },
                  required: ["value"],
                },
              },
            },
            required: ["fields"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_wait_for",
          description: "Wait for text, CSS selector, URL substring, or networkidle, then return updated ariaSnapshot.",
          parameters: {
            type: "object",
            properties: {
              text: { type: "string" },
              selector: { type: "string" },
              url: { type: "string" },
              network_idle_ms: { type: "integer", minimum: 0 },
              timeout_ms: { type: "integer", minimum: 0, default: 10000 },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_tabs",
          description: "List, select, or close open browser tabs in the current Playwright context.",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["list", "select", "close"] },
              index: { type: "integer", minimum: 0, description: "Tab index from list" },
              target_id: { type: "string", description: "Optional tab id/index string from list" },
            },
            required: ["action"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_console",
          description: "List or clear captured browser console messages and uncaught exceptions.",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["list", "clear"], default: "list" },
              level: { type: "string" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_network",
          description: "List or clear captured network responses and failed requests.",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["list", "clear"], default: "list" },
              failed_only: { type: "boolean", default: false },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "playwright_navigate",
          description: "Navigate session history back, forward, or reload the active page.",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["back", "forward", "reload"] },
            },
            required: ["action"],
          },
        },
      },
    ];

    const minimalNames = new Set(["playwright_open", "playwright_act"]);
    const names = new Set(all.map((tool) => tool.function.name));
    if (toolSet === "minimal") {
      const missing = [...minimalNames].filter((name) => !names.has(name));
      if (missing.length > 0) {
        throw new Error(`Playwright tool definitions are missing minimal tools: ${missing.join(", ")}`);
      }
    }
    if (!Array.isArray(excludeTools) || excludeTools.some((name) => typeof name !== "string")) {
      throw new Error("excluded tool names must be strings");
    }
    if (strictExclusions) {
      const unknown = excludeTools.filter((name) => !names.has(name));
      if (unknown.length > 0) {
        throw new Error(`cannot exclude unknown Playwright tool(s): ${unknown.join(", ")}`);
      }
    }
    const excluded = new Set(excludeTools);
    const selected = all.filter((tool) => {
      const name = tool.function.name;
      if (toolSet === "minimal" && !minimalNames.has(name)) return false;
      if (excluded.has(name)) return false;

      return true;
    });

    return {
      tools: selected,
      exposedToolNames: selected.map((t) => t.function.name),
      toolSchemaChars: JSON.stringify(selected).length,
    };
  }

  async #resolveLocator(page, target) {
    const { role, name, selector, exact = false, nth } = target ?? {};
    let loc;
    if (typeof selector === "string" && selector.trim()) {
      loc = page.locator(selector);
    } else if (typeof role === "string" && role.trim()) {
      const opts = name != null && String(name) !== "" ? { name: String(name), exact: Boolean(exact) } : undefined;
      loc = page.getByRole(role.trim(), opts);
    } else if (typeof name === "string" && name.trim()) {
      loc = page.getByText(name, { exact: Boolean(exact) });
    } else {
      return { ok: false, error: "target requires 'role', 'name', or 'selector'" };
    }

    let count;
    try {
      count = await loc.count();
    } catch (err) {
      return { ok: false, error: `invalid locator: ${err.message}` };
    }
    if (count === 0) {
      return { ok: false, error: "no element matched locator" };
    }
    if (nth != null) {
      const idx = Number(nth);
      if (!Number.isInteger(idx) || idx < 0 || idx >= count) {
        return { ok: false, error: `nth=${nth} out of range for ${count} matches` };
      }

      return { ok: true, locator: loc.nth(idx) };
    }
    if (count > 1) {
      return {
        ok: false,
        error: `locator matched ${count} elements; specify 'nth', 'exact: true', or a narrower selector`,
      };
    }

    return { ok: true, locator: loc.first() };
  }

  async callToolRaw(name, args = {}) {
    try {
      if (name === "playwright_open") {
        const check = validatePlaywrightUrl(args.url);
        if (!check.ok) {
          return toolErr(check.error);
        }
        const page = await this.ensureActivePage();
        await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: 30_000 });

        return { ok: true, text: await this.snapshot(), isError: false, category: null };
      }

      if (name === "playwright_navigate") {
        const page = await this.ensureActivePage();
        if (args.action === "back") await page.goBack({ timeout: actionTimeoutMs });
        else if (args.action === "forward") await page.goForward({ timeout: actionTimeoutMs });
        else if (args.action === "reload") await page.reload({ timeout: actionTimeoutMs });
        else return toolErr(`unknown navigate action '${args.action}'`);

        return { ok: true, text: await this.snapshot(), isError: false, category: null };
      }

      if (name === "playwright_wait_for") {
        const page = await this.ensureActivePage();
        const timeout = clamp(Number(args.timeout_ms ?? 10_000), 100, 30_000);
        const present = [
          args.text != null,
          args.selector != null,
          args.url != null,
          args.network_idle_ms != null,
        ].filter(Boolean).length;
        if (present !== 1) {
          return toolErr("playwright_wait_for requires exactly one of: text, selector, url, network_idle_ms");
        }
        if (args.text != null) {
          if (typeof args.text !== "string" || !args.text.trim()) {
            return toolErr("playwright_wait_for 'text' must be a non-empty string");
          }
          await page.getByText(args.text).first().waitFor({ state: "visible", timeout });
        } else if (args.selector != null) {
          if (typeof args.selector !== "string" || !args.selector.trim()) {
            return toolErr("playwright_wait_for 'selector' must be a non-empty string");
          }
          await page.locator(args.selector).first().waitFor({ state: "attached", timeout });
        } else if (args.url != null) {
          if (typeof args.url !== "string" || !args.url.trim()) {
            return toolErr("playwright_wait_for 'url' must be a non-empty string");
          }
          const substr = args.url;
          await page.waitForURL((u) => u.href.includes(substr), { timeout });
        } else {
          const requestedQuiet = Number(args.network_idle_ms);
          if (!Number.isFinite(requestedQuiet) || requestedQuiet < 0) {
            return toolErr("playwright_wait_for 'network_idle_ms' must be >= 0");
          }
          const quietMs = clamp(requestedQuiet, 50, timeout);
          const deadline = Date.now() + timeout;
          let quietSince = this.#inflightReqs.size === 0 ? Date.now() : null;
          while (true) {
            const now = Date.now();
            if (this.#inflightReqs.size === 0) {
              if (quietSince == null) quietSince = now;
              if (now - quietSince >= quietMs) break;
            } else {
              quietSince = null;
            }
            if (now >= deadline) {
              return toolErr(`timed out after ${timeout}ms waiting for network idle`);
            }
            await new Promise((r) => setTimeout(r, 25));
          }
        }

        return { ok: true, text: await this.snapshot(), isError: false, category: null };
      }

      if (name === "playwright_console") {
        const action = args.action ?? "list";
        if (action === "clear") {
          this.#consoleEntries = [];

          return { ok: true, text: "console cleared", isError: false, category: null };
        }
        if (action !== "list") {
          return toolErr(`unknown console action '${action}'`);
        }
        const rows = args.level
          ? this.#consoleEntries.filter((e) => e.level === args.level)
          : this.#consoleEntries;

        return { ok: true, text: JSON.stringify(rows), isError: false, category: null };
      }

      if (name === "playwright_network") {
        const action = args.action ?? "list";
        if (action === "clear") {
          this.#networkEntries = [];

          return { ok: true, text: "network log cleared", isError: false, category: null };
        }
        if (action !== "list") {
          return toolErr(`unknown network action '${action}'`);
        }
        const rows = args.failed_only
          ? this.#networkEntries.filter((e) => e.failed)
          : this.#networkEntries;

        return { ok: true, text: JSON.stringify(rows), isError: false, category: null };
      }

      if (name === "playwright_tabs") {
        this.#pages = this.#pages.filter((p) => !p.isClosed());
        const action = args.action;
        if (action === "list") {
          const rows = await Promise.all(
            this.#pages.map(async (p, idx) => ({
              index: idx,
              target_id: String(idx),
              title: await p.title().catch(() => ""),
              url: p.url(),
              active: p === this.#activePage,
            })),
          );

          return { ok: true, text: JSON.stringify(rows), isError: false, category: null };
        }
        const rawIdx = args.index ?? (args.target_id != null ? Number(args.target_id) : NaN);
        if (!Number.isInteger(rawIdx) || rawIdx < 0 || rawIdx >= this.#pages.length) {
          return toolErr(`invalid tab index '${args.index ?? args.target_id}'`);
        }
        if (action === "select") {
          this.#activePage = this.#pages[rawIdx];
          await this.#activePage.bringToFront().catch(() => {});

          return { ok: true, text: await this.snapshot(), isError: false, category: null };
        }
        if (action === "close") {
          const victim = this.#pages[rawIdx];
          await victim.close();
          this.#pages = this.#pages.filter((p) => !p.isClosed());
          if (this.#pages.length > 0 && !this.#activePage) {
            this.#activePage = this.#pages[this.#pages.length - 1];
          }
          const text = this.#activePage ? await this.snapshot() : "Tab closed";

          return { ok: true, text, isError: false, category: null };
        }

        return toolErr(`unknown tabs action '${action}'`);
      }

      if (name === "playwright_fill_form") {
        if (!Array.isArray(args.fields) || args.fields.length === 0) {
          return toolErr("missing required non-empty 'fields' array");
        }
        const page = await this.ensureActivePage();
        for (const item of args.fields) {
          const resolved = await this.#resolveLocator(page, item);
          if (!resolved.ok) {
            return toolErr(resolved.error);
          }
          await resolved.locator.fill(String(item.value ?? ""), { timeout: actionTimeoutMs });
        }

        return { ok: true, text: await this.snapshot(), isError: false, category: null };
      }

      if (name === "playwright_act") {
        const page = await this.ensureActivePage();
        const prevActive = page;
        const action = args.action;

        let dialogNote = "";
        this.#dialogHandler = null;
        this.#pendingDialogPromise = null;
        if (args.dialog_action != null) {
          if (args.dialog_action === "accept") {
            this.#dialogHandler = async (dialog) => {
              const type = dialog.type();
              const message = dialog.message();
              await dialog.accept(args.prompt_text ?? undefined);
              dialogNote = `\n\n[handled JavaScript ${type} dialog: accepted (${message})]`;
            };
          } else if (args.dialog_action === "dismiss") {
            if (args.prompt_text != null) {
              return toolErr("prompt_text requires dialog_action=accept");
            }
            this.#dialogHandler = async (dialog) => {
              const type = dialog.type();
              const message = dialog.message();
              await dialog.dismiss();
              dialogNote = `\n\n[handled JavaScript ${type} dialog: dismissed (${message})]`;
            };
          } else {
            return toolErr("dialog_action must be accept or dismiss");
          }
        } else if (args.prompt_text != null) {
          return toolErr("prompt_text requires dialog_action=accept");
        }

        try {
          if (action === "press_key") {
            if (!args.value) return toolErr("press_key requires 'value'");
            if (args.role || args.name || args.selector) {
              const res = await this.#resolveLocator(page, args);
              if (!res.ok) return toolErr(res.error);
              await res.locator.press(String(args.value), { timeout: actionTimeoutMs });
            } else {
              await page.keyboard.press(String(args.value));
            }
          } else if (action === "scroll" && !args.role && !args.name && !args.selector) {
            const amt = Number(args.amount ?? 300);
            const dir = String(args.value ?? "down").toLowerCase();
            const dx = dir === "left" ? -amt : dir === "right" ? amt : 0;
            const dy = dir === "up" ? -amt : dir === "down" ? amt : 0;
            await page.mouse.wheel(dx, dy);
          } else {
            const res = await this.#resolveLocator(page, args);
            if (!res.ok) return toolErr(res.error);
            const loc = res.locator;
            if (action === "click") {
              await loc.click({ timeout: actionTimeoutMs });
            } else if (action === "double_click") {
              await loc.dblclick({ timeout: actionTimeoutMs });
            } else if (action === "right_click") {
              await loc.click({ button: "right", timeout: actionTimeoutMs });
            } else if (action === "hover") {
              await loc.hover({ timeout: actionTimeoutMs });
            } else if (action === "fill") {
              if (args.value == null) return toolErr("fill requires 'value'");
              await loc.fill(String(args.value), { timeout: actionTimeoutMs });
            } else if (action === "select") {
              if (args.value == null) return toolErr("select requires 'value'");
              const val = String(args.value);
              try {
                await loc.selectOption({ label: val }, { timeout: actionTimeoutMs });
              } catch {
                await loc.selectOption({ value: val }, { timeout: actionTimeoutMs });
              }
            } else if (action === "drag_and_drop") {
              const dst = await this.#resolveLocator(page, {
                role: args.target_role,
                name: args.target_name,
                selector: args.target_selector,
              });
              if (!dst.ok) return toolErr(`drag destination invalid: ${dst.error}`);
              await loc.dragTo(dst.locator, { timeout: actionTimeoutMs });
            } else if (action === "scroll") {
              await loc.scrollIntoViewIfNeeded({ timeout: actionTimeoutMs });
              const amt = Number(args.amount ?? 300);
              const dir = String(args.value ?? "down").toLowerCase();
              const dx = dir === "left" ? -amt : dir === "right" ? amt : 0;
              const dy = dir === "up" ? -amt : dir === "down" ? amt : 0;
              await page.mouse.wheel(dx, dy);
            } else {
              return toolErr(`unknown action '${action}'`);
            }
          }
        } finally {
          if (this.#pendingDialogPromise) {
            await this.#pendingDialogPromise.catch(() => {});
          }
          this.#dialogHandler = null;
          this.#pendingDialogPromise = null;
        }

        // Allow microtasks / popup event delivery to settle if a new page opened.
        await new Promise((r) => setTimeout(r, 80));
        if (this.#activePage && this.#activePage !== prevActive && !this.#activePage.isClosed()) {
          await this.#activePage.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
        }

        return {
          ok: true,
          text: `${await this.snapshot()}${dialogNote}`,
          isError: false,
          category: null,
        };
      }

      return toolErr(`unknown playwright tool '${name}'`);
    } catch (err) {
      if (err?.category === "harness_error") {
        throw err;
      }
      const msg = err?.message ?? String(err);
      if (
        /Target page, context or browser has been closed|Browser has been closed|browser has disconnected/i.test(
          msg,
        )
      ) {
        const fatal = new Error(msg);
        fatal.category = "harness_error";
        throw fatal;
      }
      if (/timeout|exceeded/i.test(msg)) {
        return toolErr(`playwright action failed: ${msg.split("\n")[0]}`);
      }

      return toolErr(msg.split("\n")[0]);
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#context?.close();
    } catch {
      /* ignore */
    }
    try {
      await this.#browser?.close();
    } catch {
      /* ignore */
    }
  }
}
