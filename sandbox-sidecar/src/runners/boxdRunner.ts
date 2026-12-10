import path from "node:path";
import { randomBytes } from "node:crypto";
import { Boxd } from "@boxd-sh/sdk";
import type { MachineCreateParams } from "@boxd-sh/sdk";
import { SandboxRunner, RunnerOutput } from "./types.js";
import { SandboxRunRecord, SandboxRunResult } from "../jobs/jobTypes.js";
import { logger } from "../logger.js";
import { summarizePlan } from "./planSummary.js";

export interface BoxdRunnerOptions {
  apiKey?: string;
  /** Org (name or id) the machines are created in. */
  org?: string;
  /** Region the machines are created in, e.g. "fra" or "nyc". */
  region?: string;
  /** Snapshot to start each machine from, e.g. one with Terraform/OpenTofu installed. */
  snapshot?: string;
  vcpu?: number;
  memory?: string;
  /** Extra labels for every machine. */
  labels?: Record<string, string>;
  namePrefix?: string;
  /**
   * Limit for the whole job, from create to the last command. The machine also gets a
   * delete-after timer of this limit plus 10 minutes, so it goes away even if the sidecar
   * stops before it can delete it.
   */
  jobTimeoutMs?: number;
}

/** The part of the boxd client this runner uses. */
export interface BoxdClient {
  machines: Pick<
    Boxd["machines"],
    "create" | "setAutoHibernateTimeout" | "waitUntilReady" | "exec" | "streamExec" | "delete"
  > & {
    files: Pick<Boxd["machines"]["files"], "upload" | "download">;
  };
}

type Engine = "terraform" | "tofu";

/** One job's machine and time budget. */
interface JobContext {
  machineId: string;
  /** Milliseconds left for a step: at most `limit`, at most what is left of the job. */
  left(limit?: number): number;
}

const WORK_DIR = "/home/boxd/workspace";
const DEFAULT_VERSION = "1.5.7";
export const DEFAULT_JOB_TIMEOUT_MS = 25 * 60 * 1000;
const DELETE_AFTER_MARGIN_S = 10 * 60;
const DELETE_RETRY_DELAY_MS = 2000;
const READY_TIMEOUT_MS = 3 * 60 * 1000;
const SETUP_TIMEOUT_MS = 5 * 60 * 1000;
const ERROR_TAIL_CHARS = 4000;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/**
 * Runs Terraform/OpenTofu jobs in boxd machines (https://boxd.sh/?ref=digger).
 * Each job gets a fresh isolated machine, which is deleted when the job ends.
 */
export class BoxdSandboxRunner implements SandboxRunner {
  readonly name = "boxd";
  private readonly client: BoxdClient;

  constructor(
    private readonly options: BoxdRunnerOptions,
    client?: BoxdClient,
  ) {
    if (!client && !options.apiKey) {
      throw new Error("BOXD_API_KEY is required when SANDBOX_RUNNER=boxd");
    }
    if (options.snapshot && (options.vcpu || options.memory)) {
      logger.warn("BOXD_VCPU and BOXD_MEMORY are ignored with BOXD_SNAPSHOT: machines get the snapshot's size");
    }
    this.client = client ?? new Boxd({ apiKey: options.apiKey, region: options.region });
  }

  async run(job: SandboxRunRecord, appendLog?: (chunk: string) => void): Promise<RunnerOutput> {
    const engine: Engine = job.payload.engine === "tofu" ? "tofu" : "terraform";
    const version = job.payload.terraformVersion || DEFAULT_VERSION;
    if (!VERSION_PATTERN.test(version)) {
      throw new Error(`Invalid ${engine} version "${version}"`);
    }
    const execDir = resolveWorkingDirectory(job.payload.workingDirectory);

    const jobTimeoutMs = this.options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    const deadline = Date.now() + jobTimeoutMs;
    const machineId = await this.createMachine(
      job,
      Math.ceil(jobTimeoutMs / 1000) + DELETE_AFTER_MARGIN_S,
    );
    const ctx: JobContext = {
      machineId,
      left: (limit = Number.MAX_SAFE_INTEGER) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Job timed out after ${Math.round(jobTimeoutMs / 1000)}s`);
        }
        return Math.min(limit, remaining);
      },
    };

    try {
      // A job can be quiet for a long time (a slow apply), so the machine should not sleep.
      // Best effort: the job's own exec traffic also keeps it awake.
      await this.client.machines
        .setAutoHibernateTimeout(machineId, 0, { region: this.options.region })
        .catch((err) => logger.warn({ machineId, err }, "could not turn off auto-hibernate"));
      await this.client.machines.waitUntilReady(machineId, {
        timeout: ctx.left(READY_TIMEOUT_MS),
        region: this.options.region,
      });
      await this.ensureIacTool(ctx, engine, version);
      await this.setupWorkspace(ctx, job, execDir);

      const logs: string[] = [];
      const log = (chunk: string) => {
        logs.push(chunk);
        appendLog?.(chunk);
      };

      await this.runIac(ctx, engine, execDir, ["init", "-input=false", "-no-color"], log);

      let result: SandboxRunResult;
      if (job.payload.operation === "plan") {
        const planArgs = ["plan", "-input=false", "-no-color", "-out=tfplan.binary"];
        if (job.payload.isDestroy) {
          planArgs.splice(1, 0, "-destroy");
        }
        await this.runIac(ctx, engine, execDir, planArgs, log);

        await this.execChecked(
          ctx,
          `${engine} show -json tfplan.binary > tfplan.json`,
          `${engine} show`,
          { cwd: execDir, env: { TF_IN_AUTOMATION: "1" } },
        );
        const planJSON = Buffer.from(
          await this.client.machines.files.download(machineId, `${execDir}/tfplan.json`, {
            region: this.options.region,
          }),
        ).toString("utf8");
        const summary = summarizePlan(planJSON);
        result = {
          hasChanges: summary.hasChanges,
          resourceAdditions: summary.additions,
          resourceChanges: summary.changes,
          resourceDestructions: summary.destroys,
          planJSON: Buffer.from(planJSON, "utf8").toString("base64"),
        };
      } else {
        const applyCommand = job.payload.isDestroy ? "destroy" : "apply";
        await this.runIac(
          ctx,
          engine,
          execDir,
          [applyCommand, "-auto-approve", "-input=false", "-no-color"],
          log,
        );
        const state = await this.client.machines.files.download(
          machineId,
          `${execDir}/terraform.tfstate`,
          { region: this.options.region },
        );
        result = { state: Buffer.from(state).toString("base64") };
      }

      return { logs: logs.join(""), result };
    } finally {
      await this.deleteMachine(machineId);
    }
  }

  private async createMachine(job: SandboxRunRecord, deleteAfterSeconds: number): Promise<string> {
    const slug = job.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const name = `${this.options.namePrefix ?? "opentaco-"}${slug}-${randomBytes(2).toString("hex")}`;
    const labels = {
      ...(this.options.labels ?? {}),
      "managed-by": "opentaco-sidecar",
      "opentaco-job": job.id,
    };
    const common = {
      name,
      org: this.options.org,
      region: this.options.region,
      labels,
      // Runs user code: never join the org's private network.
      isolated: true,
      // Deleted when the job ends; this timer only matters if that delete never happens.
      deleteAfter: deleteAfterSeconds,
    };
    // A job can be quiet for a long time (a slow apply), so the machine must not go to standby.
    const params: MachineCreateParams = this.options.snapshot
      ? { ...common, fromSnapshot: this.options.snapshot, config: { autoSuspendTimeout: 0 } }
      : {
          ...common,
          config: {
            autoSuspendTimeout: 0,
            ...(this.options.vcpu ? { vcpu: this.options.vcpu } : {}),
            ...(this.options.memory ? { memory: this.options.memory } : {}),
          },
        };

    logger.info({ name, snapshot: this.options.snapshot }, "creating boxd machine");
    const machine = await this.client.machines.create(params);
    logger.info({ machineId: machine.id, name: machine.name }, "boxd machine created");
    return machine.id;
  }

  /** Deletes the job's machine, with one retry. Never throws: the job result matters more. */
  private async deleteMachine(machineId: string): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.client.machines.delete(machineId, { region: this.options.region });
        logger.info({ machineId }, "boxd machine deleted");
        return;
      } catch (err) {
        logger.error({ machineId, err, attempt }, "failed to delete boxd machine");
        if (attempt === 1) {
          await new Promise((resolve) => setTimeout(resolve, DELETE_RETRY_DELAY_MS));
        }
      }
    }
  }

  /** Installs the requested Terraform/OpenTofu version unless the machine already has it. */
  private async ensureIacTool(ctx: JobContext, engine: Engine, version: string): Promise<void> {
    const current = await this.client.machines.exec(ctx.machineId, {
      command: `command -v ${engine} >/dev/null 2>&1 && ${engine} version -json`,
      timeout: ctx.left(SETUP_TIMEOUT_MS),
      region: this.options.region,
    });
    if (current.exitCode === 0 && installedVersion(current.stdout) === version) {
      logger.info({ engine, version }, "IaC tool already installed");
      return;
    }

    logger.info({ engine, version }, "installing IaC tool at runtime");
    await this.execChecked(ctx, installScript(engine, version), `${engine} ${version} install`);
  }

  private async setupWorkspace(ctx: JobContext, job: SandboxRunRecord, execDir: string): Promise<void> {
    await this.execChecked(ctx, ["mkdir", "-p", WORK_DIR], "workspace setup");

    const archive = Buffer.from(job.payload.configArchive, "base64");
    await this.uploadExact(ctx, `${WORK_DIR}/bundle.tar.gz`, archive);

    // Leave out any state files in the archive: the state comes from the payload.
    await this.execChecked(
      ctx,
      "gunzip -c bundle.tar.gz | tar -x --exclude='terraform.tfstate' --exclude='terraform.tfstate.backup'",
      "archive extract",
      { cwd: WORK_DIR },
    );

    await this.execChecked(ctx, ["test", "-d", execDir], `working directory ${execDir}`);

    if (job.payload.state) {
      const state = Buffer.from(job.payload.state, "base64");
      await this.uploadExact(ctx, `${execDir}/terraform.tfstate`, state);
      logger.info({ stateSize: state.length }, "wrote state file to boxd machine");
    }
  }

  private async uploadExact(ctx: JobContext, filePath: string, data: Buffer): Promise<void> {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const written = await this.client.machines.files.upload(ctx.machineId, filePath, bytes, {
      region: this.options.region,
    });
    if (written !== bytes.byteLength) {
      throw new Error(`Upload of ${filePath} wrote ${written} of ${bytes.byteLength} bytes`);
    }
  }

  private async execChecked(
    ctx: JobContext,
    command: string | string[],
    what: string,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<void> {
    const result = await this.client.machines.exec(ctx.machineId, {
      command,
      ...opts,
      timeout: ctx.left(SETUP_TIMEOUT_MS),
      region: this.options.region,
    });
    if (result.exitCode !== 0) {
      const output = `${result.stdout}\n${result.stderr}`.trim();
      throw new Error(`${what} failed with exit code ${result.exitCode}\n${output}`);
    }
  }

  /** Runs one terraform/tofu command and streams its output as it arrives. */
  private async runIac(
    ctx: JobContext,
    engine: Engine,
    cwd: string,
    args: string[],
    log: (chunk: string) => void,
  ): Promise<void> {
    const timeoutMs = ctx.left();
    logger.info({ cmd: `${engine} ${args.join(" ")}`, cwd }, "running IaC command in boxd machine");

    const stream = this.client.machines.streamExec(ctx.machineId, {
      command: [engine, ...args],
      cwd,
      env: { TF_IN_AUTOMATION: "1" },
      closeStdin: true,
      region: this.options.region,
    });

    // Keep the end of the output for the error message.
    let tail = "";
    const emit = (text: string) => {
      if (!text) return;
      tail = (tail + text).slice(-ERROR_TAIL_CHARS);
      log(text);
    };
    const pump = async (source: AsyncIterable<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const bytes of source) {
        emit(decoder.decode(bytes, { stream: true }));
      }
      emit(decoder.decode());
    };

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        stream.close();
        reject(new Error(`${engine} ${args[0]} stopped: the job ran out of time`));
      }, timeoutMs);
    });

    let exitCode: number;
    try {
      [exitCode] = await Promise.race([
        Promise.all([stream.wait(), pump(stream.stdout), pump(stream.stderr)]),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }

    if (exitCode !== 0) {
      throw new Error(`${engine} ${args[0]} exited with code ${exitCode}\n${tail.trim()}`);
    }
  }
}

/**
 * The job's working directory inside the workspace. A leading "/" is relative to the
 * workspace, like in the E2B runner; paths that leave the workspace are refused.
 */
export function resolveWorkingDirectory(workingDirectory?: string): string {
  const relative = (workingDirectory ?? "").replace(/^\/+/, "");
  if (!relative) {
    return WORK_DIR;
  }
  const resolved = path.posix.resolve(WORK_DIR, relative);
  if (resolved !== WORK_DIR && !resolved.startsWith(`${WORK_DIR}/`)) {
    throw new Error(`Working directory "${workingDirectory}" is outside the workspace`);
  }
  return resolved;
}

function installedVersion(versionJSON: string): string | undefined {
  try {
    return JSON.parse(versionJSON)?.terraform_version;
  } catch {
    return undefined;
  }
}

/** Downloads the release zip for the machine's CPU and installs it in /usr/local/bin. */
export function installScript(engine: Engine, version: string): string {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid ${engine} version "${version}"`);
  }
  const url =
    engine === "tofu"
      ? `https://github.com/opentofu/opentofu/releases/download/v${version}/tofu_${version}_linux_\${arch}.zip`
      : `https://releases.hashicorp.com/terraform/${version}/terraform_${version}_linux_\${arch}.zip`;
  return [
    "set -e",
    'case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;; esac',
    'tmp="$(mktemp -d)"',
    'cd "$tmp"',
    `curl -fsSL --retry 3 -o tool.zip "${url}"`,
    `unzip -oq tool.zip ${engine}`,
    `sudo install -m 0755 ${engine} /usr/local/bin/${engine}`,
    'cd / && rm -rf "$tmp"',
    `${engine} version`,
  ].join("\n");
}
