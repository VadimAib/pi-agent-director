/**
 * tests/tool.test.ts — plan validation for the `director` tool.
 *
 * Every rejection has its own message and its own test. A mode that silently
 * degrades is worse than one that refuses.
 */

import { describe, expect, it } from "vitest";
import { planDirector, type DirectorPlan } from "../src/tool.ts";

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
