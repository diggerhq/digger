import { AppConfig } from "../config.js";
import { SandboxRunner } from "./types.js";
import { E2BSandboxRunner } from "./e2bRunner.js";
import { BoxdSandboxRunner } from "./boxdRunner.js";

export function createRunner(config: AppConfig): SandboxRunner {
  switch (config.runner) {
    case "e2b":
      return new E2BSandboxRunner(config.e2b);
    case "boxd":
      return new BoxdSandboxRunner(config.boxd);
    default:
      throw new Error(`Unsupported SANDBOX_RUNNER "${config.runner}". Use e2b or boxd`);
  }
}
