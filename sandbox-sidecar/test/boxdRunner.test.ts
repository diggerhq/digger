import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BoxdSandboxRunner,
  installScript,
  resolveWorkingDirectory,
} from "../src/runners/boxdRunner.js";
import type { SandboxRunRecord, SandboxRunPayload } from "../src/jobs/jobTypes.js";
import { FakeBoxd, commandText } from "./fakeBoxd.js";

const last = <T>(items: T[]): T => items[items.length - 1];

const PLAN_JSON = JSON.stringify({
  resource_changes: [
    { change: { actions: ["create"] } },
    { change: { actions: ["update"] } },
  ],
});

function job(overrides: Partial<SandboxRunPayload> = {}): SandboxRunRecord {
  return {
    id: "sbx_run_Ab12_cD34e",
    status: "pending",
    logs: "",
    createdAt: new Date(),
    updatedAt: new Date(),
    payload: {
      operation: "plan",
      runId: "run-1",
      orgId: "org-1",
      unitId: "unit-1",
      configurationVersionId: "cv-1",
      isDestroy: false,
      terraformVersion: "1.5.7",
      engine: "terraform",
      configArchive: Buffer.from("fake archive").toString("base64"),
      ...overrides,
    },
  };
}

/** A fake where terraform 1.5.7 is installed and every command succeeds. */
function fake(): FakeBoxd {
  const f = new FakeBoxd();
  f.execHandlers.push((call) => {
    const cmd = commandText(call.command);
    if (cmd.includes("version -json")) {
      return { stdout: JSON.stringify({ terraform_version: "1.5.7" }) };
    }
    if (cmd.includes("show -json")) {
      f.files.set(`${call.cwd}/tfplan.json`, new TextEncoder().encode(PLAN_JSON));
    }
    return undefined;
  });
  f.streamHandlers.push((call) => {
    const cmd = commandText(call.command);
    if (cmd.startsWith("terraform apply") || cmd.startsWith("terraform destroy")) {
      f.files.set(`${call.cwd}/terraform.tfstate`, new TextEncoder().encode('{"serial":2}'));
    }
    return { stdout: `out: ${cmd}\n`, stderr: `err: ${cmd}\n` };
  });
  return f;
}

const options = {
  apiKey: "test-key",
  org: "acme",
  region: "fra",
  labels: { team: "platform" },
};

test("refuses to start without an API key", () => {
  assert.throws(
    () => new BoxdSandboxRunner({}),
    /BOXD_API_KEY is required when SANDBOX_RUNNER=boxd/,
  );
});

test("plan creates an isolated machine, streams logs, summarizes and deletes the machine", async () => {
  const f = fake();
  const runner = new BoxdSandboxRunner(options, f.client());
  const chunks: string[] = [];

  const out = await runner.run(job(), (c) => chunks.push(c));

  const create = f.calls.find((c) => c.op === "create")!.args[0] as Record<string, any>;
  assert.equal(create.isolated, true);
  assert.equal(create.org, "acme");
  assert.equal(create.region, "fra");
  assert.equal(create.config.autoSuspendTimeout, 0);
  // the default job limit (25 minutes) plus 10 minutes
  assert.equal(create.deleteAfter, 25 * 60 + 10 * 60);
  const hibernate = f.calls.find((c) => c.op === "setAutoHibernateTimeout")!;
  assert.deepEqual(hibernate.args, ["machine-1", 0, { region: "fra" }]);
  assert.match(create.name, /^opentaco-sbx-run-ab12-cd34e-[0-9a-f]{4}$/);
  assert.deepEqual(create.labels, {
    team: "platform",
    "managed-by": "opentaco-sidecar",
    "opentaco-job": "sbx_run_Ab12_cD34e",
  });

  const streamed = f.calls
    .filter((c) => c.op === "streamExec")
    .map((c) => c.args[1] as Record<string, any>);
  assert.deepEqual(
    streamed.map((s) => commandText(s.command)),
    [
      "terraform init -input=false -no-color",
      "terraform plan -input=false -no-color -out=tfplan.binary",
    ],
  );
  for (const s of streamed) {
    assert.equal(s.cwd, "/home/boxd/workspace");
    assert.equal(s.closeStdin, true);
    assert.deepEqual(s.env, { TF_IN_AUTOMATION: "1" });
  }

  assert.ok(chunks.includes("out: terraform init -input=false -no-color\n"));
  assert.ok(chunks.includes("err: terraform plan -input=false -no-color -out=tfplan.binary\n"));
  assert.equal(out.logs, chunks.join(""));

  assert.equal(out.result?.hasChanges, true);
  assert.equal(out.result?.resourceAdditions, 1);
  assert.equal(out.result?.resourceChanges, 1);
  assert.equal(out.result?.resourceDestructions, 0);
  assert.equal(Buffer.from(out.result!.planJSON!, "base64").toString("utf8"), PLAN_JSON);

  assert.equal(last(f.ops()), "delete");
  assert.deepEqual(last(f.calls).args, ["machine-1", { region: "fra" }]);
  assert.equal(
    Buffer.from(f.files.get("/home/boxd/workspace/bundle.tar.gz")!).toString(),
    "fake archive",
  );
});

test("every call after create addresses the machine by the id create returned", async () => {
  const f = fake();
  f.nextId = 42;
  await new BoxdSandboxRunner(options, f.client()).run(job());
  for (const call of f.calls.filter((c) => c.op !== "create")) {
    assert.equal(call.args[0], "machine-42", `${call.op} used ${call.args[0]}`);
  }
});

test("destroy plan passes -destroy", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job({ isDestroy: true }));
  const plan = f.calls
    .filter((c) => c.op === "streamExec")
    .map((c) => commandText((c.args[1] as any).command))
    .find((c) => c.startsWith("terraform plan"));
  assert.equal(plan, "terraform plan -destroy -input=false -no-color -out=tfplan.binary");
});

test("apply writes the state from the payload and returns the new state", async () => {
  const f = fake();
  const state = Buffer.from('{"serial":1}');
  const out = await new BoxdSandboxRunner(options, f.client()).run(
    job({ operation: "apply", state: state.toString("base64"), workingDirectory: "infra/dev" }),
  );

  assert.equal(
    Buffer.from(f.files.get("/home/boxd/workspace/infra/dev/terraform.tfstate")!).toString(),
    '{"serial":2}',
  );
  const uploads = f.calls.filter((c) => c.op === "upload").map((c) => c.args[1]);
  assert.deepEqual(uploads, [
    "/home/boxd/workspace/bundle.tar.gz",
    "/home/boxd/workspace/infra/dev/terraform.tfstate",
  ]);
  assert.equal(Buffer.from(out.result!.state!, "base64").toString(), '{"serial":2}');
  const apply = f.calls
    .filter((c) => c.op === "streamExec")
    .map((c) => c.args[1] as any)
    .find((c) => c.command[1] === "apply");
  assert.equal(apply.cwd, "/home/boxd/workspace/infra/dev");
  assert.equal(last(f.ops()), "delete");
});

test("destroy apply runs terraform destroy", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job({ operation: "apply", isDestroy: true }));
  const cmds = f.calls
    .filter((c) => c.op === "streamExec")
    .map((c) => commandText((c.args[1] as any).command));
  assert.ok(cmds.includes("terraform destroy -auto-approve -input=false -no-color"));
});

test("a failing command still deletes the machine and reports the output", async () => {
  const f = fake();
  f.streamHandlers.unshift((call) =>
    commandText(call.command).startsWith("terraform plan")
      ? { stderr: "Error: Invalid resource type\n", exitCode: 1 }
      : undefined,
  );
  await assert.rejects(
    new BoxdSandboxRunner(options, f.client()).run(job()),
    /terraform plan exited with code 1\nError: Invalid resource type/,
  );
  assert.equal(last(f.ops()), "delete");
});

test("a failure before any command still deletes the machine", async () => {
  const f = fake();
  f.execHandlers.unshift((call) =>
    commandText(call.command).includes("tar -x") ? { stderr: "gzip: invalid header", exitCode: 2 } : undefined,
  );
  await assert.rejects(
    new BoxdSandboxRunner(options, f.client()).run(job()),
    /archive extract failed with exit code 2\ngzip: invalid header/,
  );
  assert.equal(f.ops().filter((o) => o === "delete").length, 1);
});

test("a failed auto-hibernate change does not fail the job", async () => {
  const f = fake();
  const client = f.client();
  client.machines.setAutoHibernateTimeout = async () => {
    throw new Error("not now");
  };
  const out = await new BoxdSandboxRunner(options, client).run(job());
  assert.equal(out.result?.hasChanges, true);
  assert.equal(last(f.ops()), "delete");
});

test("a failed delete is retried once", async () => {
  const f = fake();
  f.deleteFailures = 1;
  const out = await new BoxdSandboxRunner(options, f.client()).run(job());
  assert.equal(out.result?.hasChanges, true);
  assert.deepEqual(f.ops().slice(-2), ["delete", "delete"]);
  assert.equal(f.deleteFailures, 0);
});

test("a delete that keeps failing does not hide the job result", async () => {
  const f = fake();
  f.deleteFailures = 5;
  const out = await new BoxdSandboxRunner(options, f.client()).run(job());
  assert.equal(out.result?.hasChanges, true);
  assert.equal(f.ops().filter((o) => o === "delete").length, 2);
});

test("the machine's delete-after timer follows the job limit", async () => {
  const f = fake();
  await new BoxdSandboxRunner({ ...options, jobTimeoutMs: 60_000 }, f.client()).run(job());
  const create = f.calls[0].args[0] as Record<string, any>;
  assert.equal(create.deleteAfter, 60 + 10 * 60);
});

test("output is passed on while the command still runs", async () => {
  const f = fake();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  f.streamHandlers.unshift((call) =>
    commandText(call.command).startsWith("terraform init")
      ? { stdout: ["first\n", "second\n"], gate }
      : undefined,
  );
  const seen: string[] = [];
  // If the runner waited for the command to end before logging, "first" would never
  // arrive and the gate would never open.
  const out = await new BoxdSandboxRunner(options, f.client()).run(job(), (chunk) => {
    seen.push(chunk);
    if (chunk === "first\n") release();
  });
  assert.deepEqual(seen.slice(0, 2), ["first\n", "second\n"]);
  assert.ok(out.logs.startsWith("first\nsecond\n"));
});

test("no machine is created when create fails", async () => {
  const f = fake();
  f.failCreate = new Error("quota");
  await assert.rejects(new BoxdSandboxRunner(options, f.client()).run(job()), /quota/);
  assert.deepEqual(f.ops(), ["create"]);
});

test("skips the install when the requested version is on the machine", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job());
  const execs = f.calls.filter((c) => c.op === "exec").map((c) => commandText((c.args[1] as any).command));
  assert.ok(!execs.some((c) => c.includes("releases.hashicorp.com")));
});

test("installs the requested version when the machine has another one", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job({ terraformVersion: "1.8.5" }));
  const execs = f.calls.filter((c) => c.op === "exec").map((c) => commandText((c.args[1] as any).command));
  assert.ok(execs.some((c) => c.includes("releases.hashicorp.com/terraform/1.8.5/terraform_1.8.5_linux_")));
});

test("installs OpenTofu and runs tofu for engine tofu", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job({ engine: "tofu", terraformVersion: "1.10.0" }));
  const execs = f.calls.filter((c) => c.op === "exec").map((c) => commandText((c.args[1] as any).command));
  assert.ok(execs.some((c) => c.includes("opentofu/releases/download/v1.10.0/tofu_1.10.0_linux_")));
  const streamed = f.calls.filter((c) => c.op === "streamExec").map((c) => (c.args[1] as any).command[0]);
  assert.deepEqual(streamed, ["tofu", "tofu"]);
});

test("refuses a version that is not a plain version number, before creating a machine", async () => {
  const f = fake();
  await assert.rejects(
    new BoxdSandboxRunner(options, f.client()).run(job({ terraformVersion: "1.5.7; curl evil" })),
    /Invalid terraform version/,
  );
  assert.deepEqual(f.ops(), []);
});

test("starts from the snapshot when one is set, without a size", async () => {
  const f = fake();
  await new BoxdSandboxRunner(
    { ...options, snapshot: "opentaco-tf", vcpu: 4, memory: "16G" },
    f.client(),
  ).run(job());
  const create = f.calls[0].args[0] as Record<string, any>;
  assert.equal(create.fromSnapshot, "opentaco-tf");
  assert.equal(create.isolated, true);
  assert.deepEqual(create.config, { autoSuspendTimeout: 0 });
});

test("passes the size when set", async () => {
  const f = fake();
  await new BoxdSandboxRunner({ ...options, vcpu: 4, memory: "16G" }, f.client()).run(job());
  const create = f.calls[0].args[0] as Record<string, any>;
  assert.deepEqual(create.config, { autoSuspendTimeout: 0, vcpu: 4, memory: "16G" });
  assert.equal(create.fromSnapshot, undefined);
});

test("a command that runs past the job limit is cancelled and the machine deleted", async () => {
  const f = fake();
  f.hangingStreams.add("terraform init -input=false -no-color");
  await assert.rejects(
    new BoxdSandboxRunner({ ...options, jobTimeoutMs: 50 }, f.client()).run(job()),
    /terraform init stopped: the job ran out of time/,
  );
  assert.deepEqual(f.closedStreams, ["terraform init -input=false -no-color"]);
  assert.equal(last(f.ops()), "delete");
});

test("a short upload fails the job", async () => {
  const f = fake();
  f.uploadShortBy = 1;
  await assert.rejects(
    new BoxdSandboxRunner(options, f.client()).run(job()),
    /Upload of \/home\/boxd\/workspace\/bundle.tar.gz wrote 11 of 12 bytes/,
  );
  assert.equal(last(f.ops()), "delete");
});

test("a working directory that leaves the workspace is refused before creating a machine", async () => {
  const f = fake();
  await assert.rejects(
    new BoxdSandboxRunner(options, f.client()).run(job({ workingDirectory: "../../etc" })),
    /outside the workspace/,
  );
  assert.deepEqual(f.ops(), []);
});

test("a leading slash in the working directory is relative to the workspace", async () => {
  const f = fake();
  await new BoxdSandboxRunner(options, f.client()).run(job({ workingDirectory: "/infra" }));
  const init = f.calls.find((c) => c.op === "streamExec")!.args[1] as any;
  assert.equal(init.cwd, "/home/boxd/workspace/infra");
});

test("resolveWorkingDirectory", () => {
  assert.equal(resolveWorkingDirectory(undefined), "/home/boxd/workspace");
  assert.equal(resolveWorkingDirectory(""), "/home/boxd/workspace");
  assert.equal(resolveWorkingDirectory("."), "/home/boxd/workspace");
  assert.equal(resolveWorkingDirectory("./a/b/"), "/home/boxd/workspace/a/b");
  assert.equal(resolveWorkingDirectory("a/../b"), "/home/boxd/workspace/b");
  assert.throws(() => resolveWorkingDirectory(".."), /outside the workspace/);
  assert.equal(resolveWorkingDirectory("/etc"), "/home/boxd/workspace/etc");
  assert.throws(() => resolveWorkingDirectory("/../etc"), /outside the workspace/);
  assert.throws(() => resolveWorkingDirectory("../workspace-other"), /outside the workspace/);
});

test("installScript picks the release for the machine's CPU", () => {
  const script = installScript("terraform", "1.8.5");
  assert.match(script, /x86_64\) arch=amd64/);
  assert.match(script, /aarch64\|arm64\) arch=arm64/);
  assert.match(script, /terraform_1\.8\.5_linux_\$\{arch\}\.zip/);
  assert.throws(() => installScript("tofu", "$(id)"), /Invalid tofu version/);
});
