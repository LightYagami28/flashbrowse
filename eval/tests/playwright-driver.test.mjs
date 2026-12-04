import assert from "node:assert/strict";
import test from "node:test";
import {
  parseActionTimeoutMs,
  playwrightActionTimeoutMs,
  setPlaywrightActionTimeout,
} from "../lib/playwright-driver.js";

test("parseActionTimeoutMs accepts a positive number of milliseconds", () => {
  assert.equal(parseActionTimeoutMs("30000"), 30000);
  assert.equal(parseActionTimeoutMs(2500), 2500);
  assert.equal(parseActionTimeoutMs("1500.6"), 1501);
});

test("parseActionTimeoutMs rejects values that would silently run at the default", () => {
  for (const bad of ["abc", "", "0", "-1", Number.NaN, null, undefined]) {
    assert.throws(
      () => parseActionTimeoutMs(bad),
      /positive number of milliseconds/,
      `${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("setPlaywrightActionTimeout changes the budget the driver reads", () => {
  const original = playwrightActionTimeoutMs();
  try {
    setPlaywrightActionTimeout(30_000);
    assert.equal(playwrightActionTimeoutMs(), 30_000);
    assert.throws(
      () => setPlaywrightActionTimeout("nope"),
      /positive number of milliseconds/,
    );
    assert.equal(
      playwrightActionTimeoutMs(),
      30_000,
      "a rejected value must not change the budget",
    );
  } finally {
    setPlaywrightActionTimeout(original);
  }
});
