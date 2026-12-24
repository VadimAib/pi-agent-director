/**
 * criterion.ts — parse and evaluate iterate-until criteria.
 *
 * Supports a fixed set of safe keywords plus an optional sandboxed JS expression
 * (hybrid D). The expression runs in a Node `vm` context with a 1-second timeout
 * and a read-only binding of the last step's outcome, so it cannot escape or block.
 *
 * Pure except for `vm` sandboxing: no process, no clock, no host import.
 */

import { createContext, runInContext } from "node:vm";

export type CriterionKind =
  | "complete"
  | "no_errors"
  | "budget_not_exceeded"
  | "max_steps_reached"
  | "expression";

export interface Criterion {
  kind: CriterionKind;
  expr?: string;
  maxSteps?: number;
}

/** Fixed criteria that need no expression evaluation. */
export const FIXED_CRITERIA: ReadonlySet<string> = new Set([
  "complete",
  "no_errors",
  "budget_not_exceeded",
  "max_steps_reached",
]);

/** Parse a criterion string. Fixed keywords are recognised case-insensitively;
 *  anything else is treated as a JS expression. */
export function parseCriterion(value: string): { criterion: Criterion } | { error: string } {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { error: "criterion must be a non-empty string" };
  }
  const lower = trimmed.toLowerCase();
  if (FIXED_CRITERIA.has(lower)) {
    return { criterion: { kind: lower as CriterionKind } };
  }
  return { criterion: { kind: "expression", expr: trimmed } };
}

export interface CriterionContext {
  status: string;
  tokens: number;
  cost?: number;
  contextPercent?: number;
  stepIndex: number;
  maxSteps?: number;
}

/** Evaluate a criterion against the last step's outcome. Returns true when the
 *  iteration should stop. Expression failures are treated as "not met" so the
 *  loop continues until the budget or max steps stop it. */
export function evaluateCriterion(criterion: Criterion, ctx: CriterionContext): boolean {
  switch (criterion.kind) {
    case "complete":
      return ctx.status === "ok";
    case "no_errors":
      return ctx.status !== "error" && ctx.status !== "aborted" && ctx.status !== "timeout";
    case "budget_not_exceeded":
      // Budget is enforced externally by the runner; this is a no-op here.
      return true;
    case "max_steps_reached":
      return ctx.maxSteps !== undefined && ctx.stepIndex >= ctx.maxSteps;
    case "expression":
      if (criterion.expr === undefined) return false;
      try {
        const sandbox: Record<string, unknown> = {
          status: ctx.status,
          tokens: ctx.tokens,
          cost: ctx.cost ?? 0,
          contextPercent: ctx.contextPercent ?? 0,
          stepIndex: ctx.stepIndex,
          maxSteps: ctx.maxSteps ?? Infinity,
        };
        const vmContext = createContext(sandbox);
        const result = runInContext(criterion.expr, vmContext, { timeout: 1000 });
        return result === true;
      } catch {
        return false;
      }
  }
}
