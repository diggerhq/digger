// Live check of the boxd runner against real boxd machines.
//
//   BOXD_E2E=1 BOXD_API_KEY=... [BOXD_ORG=...] [BOXD_REGION=fra] npm run smoke:boxd
//
// Each step runs a real terraform/tofu job through BoxdSandboxRunner, which creates a machine
// and deletes it when the job ends. The script then checks the machine is gone.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { Boxd, NotFoundError } from "@boxd-sh/sdk";
import { loadConfig } from "../src/config.js";
import { BoxdSandboxRunner, type BoxdClient } from "../src/runners/boxdRunner.js";
import type { SandboxRunPayload, SandboxRunRecord } from "../src/jobs/jobTypes.js";

if (process.env.BOXD_E2E !== "1") {
  console.log("skipped: set BOXD_E2E=1 to run against real boxd machines");
  process.exit(0);
}

const config = loadConfig({ ...process.env, SANDBOX_RUNNER: "boxd" });
const boxd = new Boxd({ apiKey: config.boxd.apiKey, region: config.boxd.region });

// Record every machine the runner creates, so the script can check it was deleted.
const created: { id: string; name: string }[] = [];
const machines = boxd.machines;
const client: BoxdClient = {
  machines: {
    create: (async (params: Parameters<Boxd["machines"]["create"]>[0]) => {
      const machine = await machines.create(params);
      created.push({ id: machine.id, name: machine.name });
      return machine;
    }) as Boxd["machines"]["create"],
    setAutoHibernateTimeout: machines.setAutoHibernateTimeout.bind(machines),
    waitUntilReady: machines.waitUntilReady.bind(machines),
    exec: machines.exec.bind(machines) as Boxd["machines"]["exec"],
    streamExec: machines.streamExec.bind(machines),
    delete: machines.delete.bind(machines),
    files: machines.files,
  },
};
const runner = new BoxdSandboxRunner(config.boxd, client);

function archive(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "boxd-smoke-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), content);
    }
    const out = path.join(dir, "bundle.tar.gz");
    execFileSync("tar", ["-czf", out, "-C", dir, ...Object.keys(files)]);
    return readFileSync(out).toString("base64");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let seq = 0;
function job(payload: Partial<SandboxRunPayload> & { configArchive: string }): SandboxRunRecord {
  seq += 1;
  return {
    id: `sbx_run_smoke${seq}${randomBytes(2).toString("hex")}`,
    status: "pending",
    logs: "",
    createdAt: new Date(),
    updatedAt: new Date(),
    payload: {
      operation: "plan",
      runId: `run-${seq}`,
      orgId: "smoke",
      unitId: "smoke",
      configurationVersionId: `cv-${seq}`,
      isDestroy: false,
      ...payload,
    },
  };
}

/** Polls until the machine is gone; teardown can take a moment after delete returns. */
async function gone(id: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    try {
      await boxd.machines.get(id, { region: config.boxd.region });
    } catch (err) {
      return err instanceof NotFoundError ? "deleted" : `get failed: ${err}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "STILL EXISTS";
}

async function step<T>(name: string, fn: (log: (c: string) => void) => Promise<T>): Promise<T> {
  const before = created.length;
  let chunks = 0;
  const started = Date.now();
  let failed = false;
  try {
    return await fn(() => {
      chunks += 1;
    });
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    const machine = created[before];
    const state = machine ? await gone(machine.id) : "no machine";
    console.log(
      JSON.stringify({
        step: name,
        seconds: (Date.now() - started) / 1000,
        logChunks: chunks,
        machineId: machine?.id,
        machineName: machine?.name,
        machine: state,
      }),
    );
    // Report a leaked machine, but never instead of the step's own error.
    if (machine && !failed) assert.equal(state, "deleted", `${name}: machine ${machine.id} was not deleted`);
  }
}
async function main() {
  const mainTf = `
  resource "null_resource" "smoke" {
    triggers = { name = "boxd" }
  }
  output "id" { value = null_resource.smoke.id }
  `;
  const bundle = archive({
    "infra/main.tf": mainTf,
    // A larger file in the bundle, so the upload is not trivially small.
    "infra/blob.bin": randomBytes(5 * 1024 * 1024),
  });

  const plan = await step("terraform 1.5.7 plan", (log) =>
    runner.run(job({ configArchive: bundle, workingDirectory: "infra", terraformVersion: "1.5.7" }), log),
  );
  assert.equal(plan.result?.hasChanges, true);
  assert.equal(plan.result?.resourceAdditions, 1);
  assert.match(plan.logs, /Plan: 1 to add, 0 to change, 0 to destroy/);
  const planJSON = JSON.parse(Buffer.from(plan.result!.planJSON!, "base64").toString("utf8"));
  assert.equal(planJSON.resource_changes[0].address, "null_resource.smoke");

  const applied = await step("terraform 1.5.7 apply", (log) =>
    runner.run(job({ operation: "apply", configArchive: bundle, workingDirectory: "infra" }), log),
  );
  const state = JSON.parse(Buffer.from(applied.result!.state!, "base64").toString("utf8"));
  assert.equal(state.resources[0].type, "null_resource");
  assert.match(applied.logs, /Apply complete! Resources: 1 added/);

  const replan = await step("terraform plan with state", (log) =>
    runner.run(
      job({ configArchive: bundle, workingDirectory: "infra", state: applied.result!.state }),
      log,
    ),
  );
  assert.equal(replan.result?.hasChanges, false);

  const destroyPlan = await step("terraform plan -destroy", (log) =>
    runner.run(
      job({ configArchive: bundle, workingDirectory: "infra", state: applied.result!.state, isDestroy: true }),
      log,
    ),
  );
  assert.equal(destroyPlan.result?.resourceDestructions, 1);

  const destroyed = await step("terraform destroy", (log) =>
    runner.run(
      job({
        operation: "apply",
        configArchive: bundle,
        workingDirectory: "infra",
        state: applied.result!.state,
        isDestroy: true,
      }),
      log,
    ),
  );
  const after = JSON.parse(Buffer.from(destroyed.result!.state!, "base64").toString("utf8"));
  assert.equal(after.resources.length, 0);

  const tofu = await step("tofu 1.10.0 plan", (log) =>
    runner.run(
      job({ configArchive: bundle, workingDirectory: "infra", engine: "tofu", terraformVersion: "1.10.0" }),
      log,
    ),
  );
  assert.equal(tofu.result?.resourceAdditions, 1);
  assert.match(tofu.logs, /OpenTofu has been successfully initialized/);

  const broken = archive({ "main.tf": 'resource "null_resource" "x" {\n' });
  await step("broken config fails", async (log) => {
    await assert.rejects(runner.run(job({ configArchive: broken }), log), /terraform init exited with code 1/);
  });

  console.log(`ok: ${created.length} machines created and deleted`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
