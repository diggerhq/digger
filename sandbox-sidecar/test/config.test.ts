import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseLabels } from "../src/config.js";

test("defaults to the e2b runner", () => {
  assert.equal(loadConfig({}).runner, "e2b");
});

test("SANDBOX_RUNNER=boxd reads the BOXD_ settings", () => {
  const config = loadConfig({
    SANDBOX_RUNNER: "Boxd",
    BOXD_API_KEY: " key ",
    BOXD_ORG: "acme",
    BOXD_REGION: "fra",
    BOXD_SNAPSHOT: "opentaco-tf",
    BOXD_VCPU: "4",
    BOXD_MEMORY: "16G",
    BOXD_LABELS: "team=platform, env=prod",
    BOXD_NAME_PREFIX: "tf-",
    BOXD_JOB_TIMEOUT_SECONDS: "600",
  });
  assert.equal(config.runner, "boxd");
  assert.deepEqual(config.boxd, {
    apiKey: "key",
    org: "acme",
    region: "fra",
    snapshot: "opentaco-tf",
    vcpu: 4,
    memory: "16G",
    labels: { team: "platform", env: "prod" },
    namePrefix: "tf-",
    jobTimeoutMs: 600_000,
  });
});

test("boxd defaults", () => {
  const config = loadConfig({ SANDBOX_RUNNER: "boxd", BOXD_API_KEY: "key", BOXD_ORG: "" });
  assert.equal(config.boxd.org, undefined);
  assert.deepEqual(config.boxd.labels, {});
  assert.equal(config.boxd.namePrefix, "opentaco-");
  assert.equal(config.boxd.jobTimeoutMs, 25 * 60 * 1000);
});

test("an unknown runner is refused with the supported list", () => {
  assert.throws(
    () => loadConfig({ SANDBOX_RUNNER: "docker" }),
    /Unsupported SANDBOX_RUNNER "docker"\. Set SANDBOX_RUNNER to one of: e2b, boxd/,
  );
});

test("bad numbers are refused", () => {
  assert.throws(
    () => loadConfig({ SANDBOX_RUNNER: "boxd", BOXD_VCPU: "two" }),
    /BOXD_VCPU must be a whole number from 1 to/,
  );
  assert.throws(
    () => loadConfig({ SANDBOX_RUNNER: "boxd", BOXD_JOB_TIMEOUT_SECONDS: "-1" }),
    /BOXD_JOB_TIMEOUT_SECONDS must be a whole number from 1 to 86400/,
  );
  // Larger values would overflow Node's timer and fire at once.
  assert.throws(
    () => loadConfig({ SANDBOX_RUNNER: "boxd", BOXD_JOB_TIMEOUT_SECONDS: "3000000" }),
    /BOXD_JOB_TIMEOUT_SECONDS must be a whole number from 1 to 86400/,
  );
});

test("boxd settings are not validated for the e2b runner", () => {
  assert.doesNotThrow(() => loadConfig({ SANDBOX_RUNNER: "e2b", BOXD_VCPU: "two" }));
});

test("parseLabels", () => {
  assert.deepEqual(parseLabels(undefined), {});
  assert.deepEqual(parseLabels("a=1,,b = 2"), { a: "1", b: "2" });
  assert.deepEqual(parseLabels("empty="), { empty: "" });
  assert.throws(() => parseLabels("novalue"), /key=value/);
  assert.throws(() => parseLabels("=x"), /key=value/);
});
