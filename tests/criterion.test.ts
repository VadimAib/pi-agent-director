/**
 * criterion.test.ts — parse and evaluate iterate-until criteria.
 * Fixed keywords and sandboxed JS expressions.
 */

import { describe, expect, it } from "vitest";
import {
  evaluateCriterion,
  parseCriterion,
  type Criterion,
  type CriterionContext,
} from "../src/criterion.ts";

function ctx(overrides: Partial<CriterionContext> = {}): CriterionContext {
  return {
    status: "ok",
    tokens: 0,
    cost: undefined,
    contextPercent: undefined,
    stepIndex: 0,
    maxSteps: undefined,
    ...overrides,
  };
}

/* ── parseCriterion ──────────────────────────────────────────────────────── */

describe("parseCriterion", () => {
  it("recognises 'complete'", () => {
    const result = parseCriterion("complete");
    if ("error" in result) throw new Error(result.error);
    expect(result.criterion.kind).toBe("complete");
  });

  it("recognises 'no_errors'", () => {
    const result = parseCriterion("no_errors");
    if ("error" in result) throw new Error(result.error);
    expect(result.criterion.kind).toBe("no_errors");
  });

  it("recognises 'budget_not_exceeded'", () => {
    const result = parseCriterion("budget_not_exceeded");
    if ("error" in result) throw new Error(result.error);
    expect(result.criterion.kind).toBe("budget_not_exceeded");
  });

  it("recognises 'max_steps_reached'", () => {
    const result = parseCriterion("max_steps_reached");
    if ("error" in result) throw new Error(result.error);
    expect(result.criterion.kind).toBe("max_steps_reached");
  });

  it("is case-insensitive for fixed keywords", () => {
    for (const kw of ["COMPLETE", "Complete", "No_Errors", "MAX_STEPS_REACHED"]) {
      const result = parseCriterion(kw);
      if ("error" in result) throw new Error(result.error);
      expect(result.criterion.kind).toBe(kw.toLowerCase() as Criterion["kind"]);
    }
  });

  it("treats unknown strings as expressions", () => {
    const result = parseCriterion("tokens < 5000");
    if ("error" in result) throw new Error(result.error);
    expect(result.criterion.kind).toBe("expression");
    expect(result.criterion.expr).toBe("tokens < 5000");
  });

  it("rejects empty string", () => {
    const result = parseCriterion("");
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("non-empty");
  });

  it("rejects whitespace-only string", () => {
    const result = parseCriterion("   ");
    expect("error" in result).toBe(true);
  });
});

/* ── evaluateCriterion ──────────────────────────────────────────────────── */

describe("evaluateCriterion", () => {
  describe("complete", () => {
    it("stops when status is ok", () => {
      const c: Criterion = { kind: "complete" };
      expect(evaluateCriterion(c, ctx({ status: "ok" }))).toBe(true);
    });

    it("continues when status is error", () => {
      const c: Criterion = { kind: "complete" };
      expect(evaluateCriterion(c, ctx({ status: "error" }))).toBe(false);
    });

    it("continues when status is aborted", () => {
      const c: Criterion = { kind: "complete" };
      expect(evaluateCriterion(c, ctx({ status: "aborted" }))).toBe(false);
    });
  });

  describe("no_errors", () => {
    it("stops when status is ok", () => {
      const c: Criterion = { kind: "no_errors" };
      expect(evaluateCriterion(c, ctx({ status: "ok" }))).toBe(true);
    });

    it("continues when status is error", () => {
      const c: Criterion = { kind: "no_errors" };
      expect(evaluateCriterion(c, ctx({ status: "error" }))).toBe(false);
    });

    it("continues when status is aborted", () => {
      const c: Criterion = { kind: "no_errors" };
      expect(evaluateCriterion(c, ctx({ status: "aborted" }))).toBe(false);
    });

    it("continues when status is timeout", () => {
      const c: Criterion = { kind: "no_errors" };
      expect(evaluateCriterion(c, ctx({ status: "timeout" }))).toBe(false);
    });
  });

  describe("budget_not_exceeded", () => {
    it("always returns true", () => {
      const c: Criterion = { kind: "budget_not_exceeded" };
      expect(evaluateCriterion(c, ctx({ status: "error", tokens: 999999 }))).toBe(true);
    });
  });

  describe("max_steps_reached", () => {
    it("stops when stepIndex >= maxSteps", () => {
      const c: Criterion = { kind: "max_steps_reached", maxSteps: 3 };
      expect(evaluateCriterion(c, ctx({ stepIndex: 3, maxSteps: 3 }))).toBe(true);
      expect(evaluateCriterion(c, ctx({ stepIndex: 4, maxSteps: 3 }))).toBe(true);
    });

    it("continues when stepIndex < maxSteps", () => {
      const c: Criterion = { kind: "max_steps_reached", maxSteps: 3 };
      expect(evaluateCriterion(c, ctx({ stepIndex: 2, maxSteps: 3 }))).toBe(false);
    });

    it("returns false when maxSteps is undefined", () => {
      const c: Criterion = { kind: "max_steps_reached" };
      expect(evaluateCriterion(c, ctx({ stepIndex: 100 }))).toBe(false);
    });
  });

  describe("expression", () => {
    it("evaluates simple comparison", () => {
      const c: Criterion = { kind: "expression", expr: "tokens < 100" };
      expect(evaluateCriterion(c, ctx({ tokens: 50 }))).toBe(true);
      expect(evaluateCriterion(c, ctx({ tokens: 200 }))).toBe(false);
    });

    it("supports logical operators", () => {
      const c: Criterion = { kind: "expression", expr: "status === 'ok' && tokens < 1000" };
      expect(evaluateCriterion(c, ctx({ status: "ok", tokens: 500 }))).toBe(true);
      expect(evaluateCriterion(c, ctx({ status: "ok", tokens: 2000 }))).toBe(false);
      expect(evaluateCriterion(c, ctx({ status: "error", tokens: 500 }))).toBe(false);
    });

    it("treats malformed expression as not met (continues)", () => {
      const c: Criterion = { kind: "expression", expr: "this is not valid js!!!" };
      expect(evaluateCriterion(c, ctx({ tokens: 0 }))).toBe(false);
    });

    it("exposes cost, contextPercent, stepIndex, maxSteps", () => {
      const c: Criterion = { kind: "expression", expr: "stepIndex >= 2 && cost !== undefined" };
      expect(
        evaluateCriterion(c, ctx({ stepIndex: 2, cost: 0.5, contextPercent: 10 })),
      ).toBe(true);
      expect(
        evaluateCriterion(c, ctx({ stepIndex: 1, cost: 0.5, contextPercent: 10 })),
      ).toBe(false);
    });

    it("returns false when expr is missing", () => {
      const c: Criterion = { kind: "expression" };
      expect(evaluateCriterion(c, ctx({ tokens: 0 }))).toBe(false);
    });
  });
});
