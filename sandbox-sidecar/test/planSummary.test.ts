import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizePlan } from "../src/runners/planSummary.js";

test("counts creates, updates and deletes", () => {
  const plan = {
    resource_changes: [
      { change: { actions: ["create"] } },
      { change: { actions: ["update"] } },
      { change: { actions: ["delete", "create"] } },
      { change: { actions: ["no-op"] } },
    ],
  };
  assert.deepEqual(summarizePlan(JSON.stringify(plan)), {
    hasChanges: true,
    additions: 2,
    changes: 1,
    destroys: 1,
  });
});

test("no changes", () => {
  assert.deepEqual(summarizePlan(JSON.stringify({ resource_changes: [] })), {
    hasChanges: false,
    additions: 0,
    changes: 0,
    destroys: 0,
  });
});

test("unparseable output counts as no changes", () => {
  assert.equal(summarizePlan("not json").hasChanges, false);
});
