/**
 * tests/tool.test.ts — plan validation for the `director` tool.
 *
 * Every rejection has its own message and its own test. A mode that silently
 * degrades is worse than one that refuses.
 */

import { describe, expect, it } from "vitest";
import {
  executePlan,
  normalizeToolArgs,
  planDirector,
  type DirectorPlan,
  type DispatchDeps,
} from "../src/tool.ts";
import type { ChildClient } from "../src/runner.ts";
import type { AgentConfig } from "../src/agents.ts";

function agent(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    description: `${name} agent`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: `/agents/${name}.md`,
    ...extra,
  };
}

function unwrapPlan(result: { plan: DirectorPlan } | { error: string }): DirectorPlan {
  if ("error" in result) throw new Error(`unexpected plan error: ${result.error}`);
  return result.plan;
}

function unwrapError(result: { plan: DirectorPlan } | { error: string }): string {
  if ("plan" in result) throw new Error("unexpected plan success");
  return result.error;
}

describe("planDirector", () => {
  it("accepts a valid task call", () => {
    const plan = unwrapPlan(planDirector({ task: "do one thing" }));
    expect(plan.mode).toBe("single");
    expect(plan.steps[0]!.task).toBe("do one thing");
    expect(plan.steps[0]!.agent).toBe("worker");
    expect(plan.steps[0]!.label).toBe("worker");
  });

  it("accepts a valid tasks call", () => {
    const plan = unwrapPlan(planDirector({ tasks: [{ task: "a" }, { task: "b" }] }));
    expect(plan.mode).toBe("tasks");
    expect(plan.steps.length).toBe(2);
  });

  it("accepts a valid chain call", () => {
    const plan = unwrapPlan(planDirector({ chain: [{ task: "first" }, { task: "second" }] }));
    expect(plan.mode).toBe("chain");
    expect(plan.steps.length).toBe(2);
  });

  it("accepts a valid steer call", () => {
    const plan = unwrapPlan(planDirector({ steer: { jobId: "director-1", task: "new task" } }));
    expect(plan.mode).toBe("steer");
    expect(plan.steer).toEqual({ jobId: "director-1", task: "new task" });
  });

  it("accepts a valid cancel call", () => {
    const plan = unwrapPlan(planDirector({ cancel: { jobId: "director-1" } }));
    expect(plan.mode).toBe("cancel");
    expect(plan.cancel).toEqual({ jobId: "director-1" });
  });

  it("rejects when no mode is given", () => {
    const error = unwrapError(planDirector({}));
    expect(error).toBe('exactly one of "task", "tasks", "chain", "steer" or "cancel" is required');
  });

  it("rejects when multiple modes are given", () => {
    const error = unwrapError(planDirector({ task: "a", tasks: [{ task: "b" }] }));
    expect(error).toContain("mutually exclusive");
  });

  it("rejects empty task string", () => {
    const error = unwrapError(planDirector({ task: "" }));
    expect(error).toBe('"task" must be a non-empty string');
  });

  it("rejects empty tasks[]", () => {
    const error = unwrapError(planDirector({ tasks: [] }));
    expect(error).toBe('"tasks" must not be empty');
  });

  it("rejects too many tasks (>8)", () => {
    const error = unwrapError(
      planDirector({ tasks: Array.from({ length: 9 }, (_, i) => ({ task: `t${i}` })) }),
    );
    expect(error).toContain("holds 9 steps; the ceiling is 8");
  });

  it("rejects duplicate step labels", () => {
    const error = unwrapError(
      planDirector({
        tasks: [
          { task: "a", label: "dup" },
          { task: "b", label: "dup" },
        ],
      }),
    );
    expect(error).toContain('duplicate step label "dup"');
  });

  it("rejects invalid steer (missing jobId)", () => {
    const error = unwrapError(planDirector({ steer: { task: "x" } as unknown as Record<string, unknown> }));
    expect(error).toBe('steer.jobId must be a non-empty string');
  });

  it("rejects invalid cancel (missing jobId)", () => {
    const error = unwrapError(planDirector({ cancel: {} as unknown as Record<string, unknown> }));
    expect(error).toBe('cancel.jobId must be a non-empty string');
  });

  it("accepts maxTokens with a call-level ceiling", () => {
    const plan = unwrapPlan(planDirector({ task: "x", maxTokens: 500 }));
    expect(plan.maxTokens).toBe(500);
  });

  it("rejects negative maxTokens", () => {
    const error = unwrapError(planDirector({ task: "x", maxTokens: -1 }));
    expect(error).toBe('"maxTokens" must be a positive integer');
  });

  it("rejects negative maxCostUsd", () => {
    const error = unwrapError(planDirector({ task: "x", maxCostUsd: -0.5 }));
    expect(error).toBe('"maxCostUsd" must be a non-negative number');
  });

  it("rejects unknown confinement level", () => {
    const error = unwrapError(planDirector({ task: "x", confinement: "hyper" as unknown as string }));
    expect(error).toContain('must be "none", "policy" or "kernel"');
  });

  it("accepts valid confinement levels", () => {
    for (const level of ["none", "policy", "kernel"]) {
      const plan = unwrapPlan(planDirector({ task: "x", confinement: level }));
      expect(plan.confinement).toBe(level);
    }
  });
});

describe("planDirector call-level isolated", () => {
  it("accepts a boolean isolated in task mode", () => {
    const plan = unwrapPlan(planDirector({ task: "do one thing", isolated: true }));
    expect(plan.mode).toBe("single");
    expect(plan.isolated).toBe(true);
  });

  it("rejects a non-boolean isolated (string forms are repaired upstream by normalizeToolArgs)", () => {
    const result = planDirector({ task: "do one thing", isolated: "true" });
    expect("error" in result).toBe(true);
    expect((result as { error: string }).error).toBe('"isolated" must be a boolean');
  });

  it("keeps a step-level isolated override alongside the call-level default", () => {
    const plan = unwrapPlan(
      planDirector({ tasks: [{ task: "a", isolated: false }, { task: "b" }], isolated: true }),
    );
    expect(plan.isolated).toBe(true);
    expect(plan.steps[0]?.isolated).toBe(false);
    expect(plan.steps[1]?.isolated).toBeUndefined();
  });
});

describe("normalizeToolArgs boolean repair", () => {
  it("coerces a string call-level isolated to a boolean", () => {
    const { value: out } = normalizeToolArgs({ task: "x", isolated: "true" });
    expect(out).toMatchObject({ isolated: true });
  });

  it("coerces string step-level booleans without mutating the input", () => {
    const input = { tasks: [{ task: "a", writes: "true", isolated: "false" }] };
    const { value: out, changed } = normalizeToolArgs(input);
    expect(changed).toBe(true);
    expect(out).toMatchObject({ tasks: [{ task: "a", writes: true, isolated: false }] });
    expect(input.tasks[0]).toEqual({ task: "a", writes: "true", isolated: "false" });
  });

  it("leaves boolean args untouched (same reference returned)", () => {
    const input = { task: "x", isolated: true, model: "p/m" };
    const { value: out, changed } = normalizeToolArgs(input);
    expect(changed).toBe(false);
    expect(out).toBe(input);
  });
});

describe("planDirector resume, context and label", () => {
  it("T1: accepts resume with resumedStepIndex when the index is in range", () => {
    const plan = unwrapPlan(
      planDirector({
        resume: "/path.jsonl",
        resumedStepIndex: 1,
        tasks: [{ task: "a" }, { task: "b" }],
      }),
    );
    expect(plan.resume).toBe("/path.jsonl");
    expect(plan.resumedStepIndex).toBe(1);
  });

  it("T1: rejects resumedStepIndex without resume", () => {
    const error = unwrapError(planDirector({ resumedStepIndex: 1, task: "x" }));
    expect(error).toBe('"resume" must be a non-empty string');
  });

  it("T1: rejects resume without resumedStepIndex", () => {
    const error = unwrapError(planDirector({ resume: "/path.jsonl", task: "x" }));
    expect(error).toBe('"resumedStepIndex" is required when "resume" is set');
  });

  it("T1: rejects an empty resume string", () => {
    const error = unwrapError(planDirector({ resume: "", resumedStepIndex: 0, task: "x" }));
    expect(error).toBe('"resume" must be a non-empty string');
  });

  it("T1: rejects resumedStepIndex out of range", () => {
    const error = unwrapError(
      planDirector({
        resume: "/path.jsonl",
        resumedStepIndex: 5,
        tasks: [{ task: "x" }, { task: "y" }],
      }),
    );
    expect(error).toContain("out of range");
    expect(error).toContain('tasks has 2 step(s)');
  });

  it("T1: rejects a negative resumedStepIndex", () => {
    const error = unwrapError(
      planDirector({ resume: "/path.jsonl", resumedStepIndex: -1, tasks: [{ task: "x" }] }),
    );
    expect(error).toBe('"resumedStepIndex" must be a non-negative integer');
  });

  it("T2: accepts call-level context", () => {
    const plan = unwrapPlan(planDirector({ task: "x", context: "focus on security" }));
    expect(plan.context).toBe("focus on security");
  });

  it("T2: rejects an empty string context", () => {
    const error = unwrapError(planDirector({ task: "x", context: "" }));
    expect(error).toBe('"context" must be a non-empty string');
  });

  it("T3: uses call-level label instead of the agent name", () => {
    const plan = unwrapPlan(planDirector({ task: "x", label: "review" }));
    expect(plan.label).toBe("review");
  });

  it("T3: no call-level label leaves plan.label unset; the step label defaults to the agent name", () => {
    const plan = unwrapPlan(planDirector({ task: "x" }));
    expect(plan.label).toBeUndefined();
    expect(plan.steps[0]!.label).toBe("worker");
  });
});

describe("isolated precedence into dispatch", () => {
  function deps() {
    const created: Array<{ isolated?: boolean }> = [];
    const runRequests: Array<{ isolated?: boolean; isolatedCwd?: string }> = [];
    const client = {} as unknown as ChildClient;
    const d = {
      cwd: "/project",
      sessionLimits: { maxTokens: 1_000_000 },
      resolveAgent: () => agent("worker") as unknown as AgentConfig,
      skillPointers: () => [] as string[],
      createClient: async (
        _a: AgentConfig,
        _cwd?: string,
        _parent?: unknown,
        _ext?: string,
        _model?: string,
        _noSkills?: boolean,
        _confinement?: unknown,
        isolated?: boolean,
      ) => {
        created.push({ isolated });
        return { client, isolatedCwd: "/tmp/iso" };
      },
      runChild: async (request: { isolated?: boolean; isolatedCwd?: string }) => {
        runRequests.push({ isolated: request.isolated, isolatedCwd: request.isolatedCwd });
        return {
          status: "ok",
          text: "done",
          tokens: 10,
          cost: 0,
          contextPercent: 0,
          sessionFile: "/s.jsonl",
          stderr: "",
          durationMs: 5,
        };
      },
      now: () => 0,
    } as unknown as DispatchDeps;
    return { d, created, runRequests };
  }

  it("task mode: call-level isolated reaches createClient and runChild", async () => {
    const { d, created, runRequests } = deps();
    const plan = unwrapPlan(planDirector({ task: "x", isolated: true }));
    await executePlan(plan, d);
    expect(created[0]?.isolated).toBe(true);
    expect(runRequests[0]?.isolated).toBe(true);
    expect(runRequests[0]?.isolatedCwd).toBe("/tmp/iso");
  });

  it("tasks mode: step override wins over the call-level default", async () => {
    const { d, created, runRequests } = deps();
    const plan = unwrapPlan(
      planDirector({ tasks: [{ task: "a", isolated: false }, { task: "b" }], isolated: true }),
    );
    await executePlan(plan, d);
    expect(created.map((entry) => entry.isolated)).toEqual([false, true]);
    expect(runRequests.map((entry) => entry.isolated)).toEqual([false, true]);
  });

  it("no isolated anywhere: dispatch runs non-isolated", async () => {
    const { d, created, runRequests } = deps();
    const plan = unwrapPlan(planDirector({ task: "x" }));
    await executePlan(plan, d);
    expect(created[0]?.isolated).toBe(false);
    expect(runRequests[0]?.isolated).toBe(false);
    // isolatedCwd is only present for isolated clients; here createClient still
    // reports one (fake), and runChild must forward it unchanged.
    expect(runRequests[0]?.isolatedCwd).toBe("/tmp/iso");
  });
});
