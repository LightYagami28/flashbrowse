/**
 * Evaluate and validate task success criteria via Playwright or offline schema checks.
 */

export const VALID_CRITERION_KINDS = new Set([
  "dom_text",
  "element_state",
  "evaluate",
]);

export function compileEvaluateExpression(expression) {
  if (typeof expression !== "string" || !expression.trim()) {
    throw new Error("evaluate criterion requires non-empty string 'expression'");
  }
  // Compile offline with Function constructor matching in-page semantics.
  new Function(`return !!(${expression});`);
}

export function validateCriterion(criterion) {
  if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) {
    return { ok: false, detail: "criterion must be an object" };
  }
  const kind = criterion.kind;
  if (!VALID_CRITERION_KINDS.has(kind)) {
    return { ok: false, detail: `unknown kind ${String(kind)}` };
  }
  if (kind === "dom_text" || kind === "element_state") {
    if (typeof criterion.selector !== "string" || !criterion.selector.trim()) {
      return { ok: false, detail: `${kind} criterion requires non-empty 'selector'` };
    }
    if (criterion.prop != null && typeof criterion.prop !== "string") {
      return { ok: false, detail: `${kind} 'prop' must be a string` };
    }
    if (
      kind === "dom_text" &&
      typeof criterion.equals !== "string" &&
      typeof criterion.includes !== "string"
    ) {
      return {
        ok: false,
        detail: "dom_text criterion requires string 'equals' or 'includes'",
      };
    }
    if (kind === "element_state" && typeof criterion.equals !== "string") {
      return {
        ok: false,
        detail: "element_state criterion requires string 'equals'",
      };
    }

    return { ok: true };
  }
  if (kind === "evaluate") {
    try {
      compileEvaluateExpression(criterion.expression);

      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        detail: `invalid evaluate expression: ${err.message}`,
      };
    }
  }

  return { ok: false, detail: `unknown kind ${String(kind)}` };
}

/**
 * @param {import('playwright').Page} page
 * @param {object} criterion
 */
export async function checkCriterion(page, criterion) {
  const kind = criterion.kind;
  const sel = criterion.selector;
  if (kind === "dom_text") {
    if (criterion.equals == null && criterion.includes == null) {
      return { ok: false, detail: `dom_text ${sel} has no equals/includes` };
    }
    const loc = page.locator(sel).first();
    if ((await page.locator(sel).count()) === 0) {
      return { ok: false, detail: `dom_text ${sel} not found` };
    }
    const text = await loc.innerText({ timeout: 5000 });
    if (criterion.equals != null && text.trim() !== criterion.equals) {
      return {
        ok: false,
        detail: `text ${JSON.stringify(text.trim())} != ${criterion.equals}`,
      };
    }
    if (criterion.includes != null && !text.includes(criterion.includes)) {
      return { ok: false, detail: `text missing ${criterion.includes}` };
    }

    return { ok: true };
  }
  if (kind === "element_state") {
    if (criterion.equals == null) {
      return { ok: false, detail: `element_state ${sel} has no equals` };
    }
    if ((await page.locator(sel).count()) === 0) {
      return { ok: false, detail: `element_state ${sel} not found` };
    }
    const prop = criterion.prop ?? "value";
    const value = await page.locator(sel).first().evaluate(
      (el, p) => {
        if (p === "value") return el.value;
        if (p === "checked") return el.checked;

        return el.getAttribute(p);
      },
      prop,
      { timeout: 5000 },
    );
    const got =
      value === true || value === false ? String(value) : String(value ?? "");
    if (criterion.equals != null && got !== criterion.equals) {
      return {
        ok: false,
        detail: `${prop}=${JSON.stringify(got)} != ${criterion.equals}`,
      };
    }

    return { ok: true };
  }
  if (kind === "evaluate") {
    compileEvaluateExpression(criterion.expression);
    const ok = await page.evaluate((expr) => {
      return Boolean(new Function(`return !!(${expr});`)());
    }, criterion.expression);
    if (!ok) {
      return {
        ok: false,
        detail: `evaluate got ${JSON.stringify(ok)}`,
      };
    }

    return { ok: true };
  }

  return { ok: false, detail: `unknown kind ${kind}` };
}

export async function checkSuccess(page, criteria) {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { ok: false, failures: ["task has no success criteria"] };
  }
  const failures = [];
  for (const c of criteria) {
    const r = await checkCriterion(page, c);
    if (!r.ok) failures.push(r.detail);
  }

  return { ok: failures.length === 0, failures };
}
