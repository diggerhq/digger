import dotenv from "dotenv";

dotenv.config();

export type RunnerType = "e2b" | "boxd";

const RUNNER_TYPES: RunnerType[] = ["e2b", "boxd"];
const MAX_JOB_TIMEOUT_S = 24 * 60 * 60;

export interface AppConfig {
  port: number;
  runner: RunnerType;
  e2b: {
    apiKey?: string;
    bareBonesTemplateId?: string; // Base template for custom versions
  };
  boxd: {
    apiKey?: string;
    org?: string;
    region?: string;
    snapshot?: string; // Machine snapshot to start from (Terraform/OpenTofu preinstalled)
    vcpu?: number;
    memory?: string;
    labels: Record<string, string>;
    namePrefix: string;
    jobTimeoutMs: number;
  };
}

const parsePort = (value: string | undefined, fallback: number) => {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
};

const optional = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const parsePositiveInt = (name: string, value: string | undefined, max = Number.MAX_SAFE_INTEGER) => {
  const trimmed = optional(value);
  if (trimmed === undefined) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}, got "${trimmed}"`);
  }
  return parsed;
};

// "team=platform,env=prod" -> { team: "platform", env: "prod" }
export const parseLabels = (value: string | undefined): Record<string, string> => {
  const labels: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(`BOXD_LABELS entries must look like key=value, got "${trimmed}"`);
    }
    labels[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return labels;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const runnerEnv = (env.SANDBOX_RUNNER || "e2b").trim().toLowerCase();

  if (!RUNNER_TYPES.includes(runnerEnv as RunnerType)) {
    throw new Error(
      `Unsupported SANDBOX_RUNNER "${runnerEnv}". Set SANDBOX_RUNNER to one of: ${RUNNER_TYPES.join(", ")}`,
    );
  }
  const runner = runnerEnv as RunnerType;

  return {
    port: parsePort(env.PORT, 9100),
    runner,
    e2b: {
      apiKey: env.E2B_API_KEY,
      bareBonesTemplateId: env.E2B_BAREBONES_TEMPLATE_ID,
    },
    boxd: {
      apiKey: optional(env.BOXD_API_KEY),
      org: optional(env.BOXD_ORG),
      region: optional(env.BOXD_REGION),
      snapshot: optional(env.BOXD_SNAPSHOT),
      vcpu: runner === "boxd" ? parsePositiveInt("BOXD_VCPU", env.BOXD_VCPU) : undefined,
      memory: optional(env.BOXD_MEMORY),
      labels: runner === "boxd" ? parseLabels(env.BOXD_LABELS) : {},
      namePrefix: optional(env.BOXD_NAME_PREFIX) ?? "opentaco-",
      // Default 25 minutes: below statesman's default poll timeout of 30 minutes.
      jobTimeoutMs:
        ((runner === "boxd"
          ? parsePositiveInt("BOXD_JOB_TIMEOUT_SECONDS", env.BOXD_JOB_TIMEOUT_SECONDS, MAX_JOB_TIMEOUT_S)
          : undefined) ?? 25 * 60) * 1000,
    },
  };
}
