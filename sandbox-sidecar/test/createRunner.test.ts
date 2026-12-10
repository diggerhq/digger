import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { createRunner } from "../src/runners/index.js";

test("SANDBOX_RUNNER=boxd selects the boxd runner", () => {
  const runner = createRunner(loadConfig({ SANDBOX_RUNNER: "boxd", BOXD_API_KEY: "key" }));
  assert.equal(runner.name, "boxd");
});

test("the boxd runner needs an API key", () => {
  assert.throws(
    () => createRunner(loadConfig({ SANDBOX_RUNNER: "boxd" })),
    /BOXD_API_KEY is required when SANDBOX_RUNNER=boxd/,
  );
});

test("SANDBOX_RUNNER=e2b still selects the E2B runner", () => {
  const runner = createRunner(loadConfig({ SANDBOX_RUNNER: "e2b", E2B_API_KEY: "key" }));
  assert.equal(runner.name, "e2b");
});
