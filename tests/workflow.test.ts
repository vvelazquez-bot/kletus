import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
}

interface Job {
  "runs-on"?: string;
  strategy?: { matrix?: { os?: string[] } };
  permissions?: unknown;
  needs?: string[];
  if?: string;
  uses?: string;
  steps?: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  jobs: Record<string, Job>;
}

const WORKFLOW_URL = new URL("../.github/workflows/ci.yml", import.meta.url);

function load(): Workflow {
  return parse(readFileSync(WORKFLOW_URL, "utf8")) as Workflow;
}

const PINNED_TO_COMMIT = /@[0-9a-f]{40}$/;

function problems(workflow: Workflow): string[] {
  const found: string[] = [];
  const jobs = Object.entries(workflow.jobs);

  if ("pull_request_target" in workflow.on) {
    found.push("the workflow runs on pull_request_target");
  }

  if (JSON.stringify(workflow.permissions) !== '{"contents":"read"}') {
    found.push("top-level permissions are not exactly contents: read");
  }

  for (const [id, job] of jobs) {
    if (job.permissions !== undefined) {
      found.push(`${id}: sets its own permissions`);
    }

    const runners = [job["runs-on"] ?? "", ...(job.strategy?.matrix?.os ?? [])];
    for (const runner of runners) {
      if (runner.endsWith("-latest")) {
        found.push(`${id}: runner ${runner} has no version`);
      }
    }

    const uses = [job.uses, ...(job.steps ?? []).map((step) => step.uses)];
    for (const action of uses) {
      if (action !== undefined && !PINNED_TO_COMMIT.test(action)) {
        found.push(`${id}: ${action} is not pinned to a commit`);
      }
    }

    for (const step of job.steps ?? []) {
      if (
        step.uses?.startsWith("actions/checkout@") === true &&
        step.with?.["persist-credentials"] !== false
      ) {
        found.push(`${id}: checkout keeps its credentials`);
      }
    }
  }

  const ci = workflow.jobs.ci;
  if (ci === undefined) {
    return [...found, "there is no ci job"];
  }

  if (ci.if !== "always()") {
    found.push("ci does not run with if: always()");
  }

  const needs = ci.needs ?? [];
  for (const [id] of jobs) {
    if (id !== "ci" && !needs.includes(id)) {
      found.push(`ci does not depend on ${id}`);
    }
  }

  // Each result has to reach a step through an environment variable, and
  // that step has to compare the variable with "success".
  for (const id of needs) {
    const checked = (ci.steps ?? []).some((step) =>
      Object.entries(step.env ?? {}).some(
        ([name, value]) =>
          value === `\${{ needs.${id}.result }}` &&
          step.run?.includes(`test "\${${name}}" = "success"`) === true,
      ),
    );
    if (!checked) {
      found.push(`ci does not check the result of ${id}`);
    }
  }

  return found;
}

test("the workflow keeps its rules", () => {
  expect(problems(load())).toEqual([]);
});

test.each<[string, (workflow: Workflow) => void, string]>([
  [
    "an action pinned to a tag",
    (workflow) => {
      const step = workflow.jobs.verify?.steps?.[0];
      if (step !== undefined) step.uses = "actions/checkout@v7";
    },
    "verify: actions/checkout@v7 is not pinned to a commit",
  ],
  [
    "missing permissions",
    (workflow) => {
      delete workflow.permissions;
    },
    "top-level permissions are not exactly contents: read",
  ],
  [
    "wider permissions",
    (workflow) => {
      workflow.permissions = { contents: "write" };
    },
    "top-level permissions are not exactly contents: read",
  ],
  [
    "a job with its own permissions",
    (workflow) => {
      const job = workflow.jobs.deps;
      if (job !== undefined) job.permissions = { "pull-requests": "write" };
    },
    "deps: sets its own permissions",
  ],
  [
    "ci without if: always()",
    (workflow) => {
      delete workflow.jobs.ci?.if;
    },
    "ci does not run with if: always()",
  ],
  [
    "ci not depending on a job",
    (workflow) => {
      const ci = workflow.jobs.ci;
      if (ci !== undefined) ci.needs = ["verify", "secrets"];
    },
    "ci does not depend on deps",
  ],
  [
    "ci not checking one result",
    (workflow) => {
      const step = workflow.jobs.ci?.steps?.[0];
      if (step !== undefined) {
        step.run = step.run?.replace('test "${DEPS}" = "success"', "") ?? "";
      }
    },
    "ci does not check the result of deps",
  ],
  [
    "a new job that ci ignores",
    (workflow) => {
      workflow.jobs.extra = { "runs-on": "ubuntu-26.04", steps: [] };
    },
    "ci does not depend on extra",
  ],
  [
    "pull_request_target",
    (workflow) => {
      workflow.on.pull_request_target = {};
    },
    "the workflow runs on pull_request_target",
  ],
  [
    "a runner without a version",
    (workflow) => {
      const job = workflow.jobs.secrets;
      if (job !== undefined) job["runs-on"] = "ubuntu-latest";
    },
    "secrets: runner ubuntu-latest has no version",
  ],
  [
    "a checkout that keeps its credentials",
    (workflow) => {
      delete workflow.jobs.deps?.steps?.[0]?.with;
    },
    "deps: checkout keeps its credentials",
  ],
])("the check catches %s", (_case, damage, expected) => {
  const workflow = load();
  damage(workflow);

  expect(problems(workflow)).toContain(expected);
});
