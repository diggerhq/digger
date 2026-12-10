import { logger } from "../logger.js";

export interface PlanSummary {
  hasChanges: boolean;
  additions: number;
  changes: number;
  destroys: number;
}

/**
 * Counts the resource changes in the output of `terraform show -json <plan>`.
 * Shared by every runner so they report plans the same way.
 */
export function summarizePlan(planJSON: string): PlanSummary {
  try {
    const parsed = JSON.parse(planJSON);
    const changes = parsed?.resource_changes ?? [];
    let additions = 0;
    let updates = 0;
    let destroys = 0;

    for (const change of changes) {
      const actions: string[] = change?.change?.actions ?? [];
      if (actions.includes("create")) additions += 1;
      if (actions.includes("update")) updates += 1;
      if (actions.includes("delete") || actions.includes("destroy"))
        destroys += 1;
      if (actions.includes("replace")) {
        additions += 1;
        destroys += 1;
      }
    }

    return {
      hasChanges: additions + updates + destroys > 0,
      additions,
      changes: updates,
      destroys,
    };
  } catch (error) {
    logger.warn({ error }, "failed to parse terraform plan JSON");
    return {
      hasChanges: false,
      additions: 0,
      changes: 0,
      destroys: 0,
    };
  }
}
