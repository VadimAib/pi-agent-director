/**
 * budget.ts — pure arithmetic over accumulated usage.
 *
 * No process, no clock, no I/O, and no host import: every function takes a value and
 * returns a value, so the ceiling can be tested without spawning anything. `runner.ts`
 * feeds it `message_end` usage; `records.ts` persists the state it returns.
 *
 * Model (`README.md` "Budget model"):
 *
 *   - **There is no default ceiling.** A run is bounded by what the caller sets, by the
 *     model's context window, and by the caller's abort. `maxTokens`/`maxCostUsd` are
 *     opt-in; `Infinity` is the internal spelling of "no ceiling" (Q84).
 *   - Tokens are enforced when a ceiling is set. USD is enforced only when a ceiling is set
 *     *and* the cost is known (Q33: `cost.total` can be zero, which makes a USD ceiling
 *     fictional).
 *   - Three levels, precedence call > agent `.md` > global constant.
 *   - The ceiling is inclusive: `tokens > maxTokens` fires, `tokens === maxTokens` does not.
 *   - One ceiling, one grace turn. The turn that crosses it returns `wrap-up`; the next
 *     turn that is still over returns `abort` (Q34). The overshoot is a documented
 *     guarantee boundary, not a bug.
 *   - A session that is already over its ceiling refuses to start, naming the figure and
 *     the flag (Q37: no override parameter, or the model raises its own ceiling).
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

export interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens?: number;
  cost?: {
    total?: number;
    totalFromProvider?: boolean;
  };
}

export type CostBasis = "billed" | "estimated" | "unavailable";

export interface BudgetScope {
  maxTokens: number;
  maxCostUsd?: number;
  maxTurns?: number;        // from settings.defaultMaxTurns; undefined = unlimited
  graceTurns?: number;      // from settings.graceTurns; extra turns after wrap-up before abort
}

export const DEFAULT_CALL_MAX_TOKENS = Number.POSITIVE_INFINITY;
export const DEFAULT_SESSION_MAX_TOKENS = Number.POSITIVE_INFINITY;

export const UNLIMITED = Number.POSITIVE_INFINITY;

export const CHILD_FIXED_COST_TOKENS = 2_500;

export const DEFAULT_GRACE_TURNS = 1;

export const MAX_TOKENS_FLAG = "director-max-tokens";
export const MAX_COST_FLAG = "director-max-cost-usd";

export const DEFAULT_CALL_BUDGET: BudgetScope = { maxTokens: DEFAULT_CALL_MAX_TOKENS };
export const DEFAULT_SESSION_BUDGET: BudgetScope = { maxTokens: DEFAULT_SESSION_MAX_TOKENS };

export interface BudgetState {
  tokens: number;
  cost: number | undefined;
  costBasis: CostBasis;
  turns: number;
  overSinceTurn: number | undefined;
}

export interface TurnResult {
  state: BudgetState;
  verdict: "ok" | "wrap-up" | "abort";
  reason?: string;
}

export interface SessionVerdict {
  allowed: boolean;
  reason?: string;
}

export interface BudgetRecord {
  tokens: number;
  turns: number;
  costBasis: CostBasis;
  cost?: number;
  overSinceTurn?: number;
}

export function emptyBudget(): BudgetState {
  return { tokens: 0, cost: 0, costBasis: "billed", turns: 0, overSinceTurn: undefined };
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function usageTokens(usage: UsageLike): number {
  const reported = usage.totalTokens;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) return reported;
  return count(usage.input) + count(usage.output) + count(usage.cacheRead) + count(usage.cacheWrite);
}

function usageCost(usage: UsageLike): { total: number; billed: boolean } | undefined {
  const total = usage.cost?.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return { total, billed: usage.cost?.totalFromProvider === true };
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    totalFromProvider?: boolean;
  };
}

function costOf(usage: UsageTotals): UsageTotals["cost"] {
  const cost = usage.cost ?? ({} as UsageTotals["cost"]);
  return {
    input: count(cost.input),
    output: count(cost.output),
    cacheRead: count(cost.cacheRead),
    cacheWrite: count(cost.cacheWrite),
    total: count(cost.total),
    ...(cost.totalFromProvider === undefined ? {} : { totalFromProvider: cost.totalFromProvider }),
  };
}

export function addUsage(a: UsageTotals | undefined, b: UsageTotals): UsageTotals {
  if (a === undefined) return b;
  const left = costOf(a);
  const right = costOf(b);
  const billed = left.totalFromProvider === true && right.totalFromProvider === true;
  return {
    input: count(a.input) + count(b.input),
    output: count(a.output) + count(b.output),
    cacheRead: count(a.cacheRead) + count(b.cacheRead),
    cacheWrite: count(a.cacheWrite) + count(b.cacheWrite),
    totalTokens: count(a.totalTokens) + count(b.totalTokens),
    cost: {
      input: left.input + right.input,
      output: left.output + right.output,
      cacheRead: left.cacheRead + right.cacheRead,
      cacheWrite: left.cacheWrite + right.cacheWrite,
      total: left.total + right.total,
      ...(billed ? { totalFromProvider: true } : {}),
    },
  };
}

export function resolveBudget(
  global: BudgetScope,
  agent?: Partial<BudgetScope>,
  call?: Partial<BudgetScope>,
): BudgetScope {
  const maxTokens = call?.maxTokens ?? agent?.maxTokens ?? global.maxTokens;
  const maxCostUsd = call?.maxCostUsd ?? agent?.maxCostUsd ?? global.maxCostUsd;
  return maxCostUsd === undefined ? { maxTokens } : { maxTokens, maxCostUsd };
}

export function formatTokens(tokens: number, maxTokens: number): string {
  return maxTokens === UNLIMITED ? `tokens=${tokens}` : `tokens=${tokens}/${maxTokens}`;
}

export function ceilingOrNull(maxTokens: number): number | null {
  return maxTokens === UNLIMITED ? null : maxTokens;
}

export function formatCost(cost: number | undefined): string {
  return cost === undefined ? "unavailable" : `$${cost.toFixed(4)}`;
}

export function recordUsage(
  state: BudgetState,
  usage: UsageLike,
  limits: BudgetScope,
): TurnResult {
  const thisTurn = usageTokens(usage);
  const tokens = state.tokens + thisTurn;
  const turnCost = usageCost(usage);

  let cost = state.cost;
  let costBasis = state.costBasis;
  if (costBasis === "unavailable" || turnCost === undefined) {
    cost = undefined;
    costBasis = "unavailable";
  } else {
    cost = (cost ?? 0) + turnCost.total;
    costBasis = costBasis === "billed" && turnCost.billed ? "billed" : "estimated";
  }

  const turns = state.turns + 1;
  const overTokens = tokens > limits.maxTokens;
  const overCost =
    limits.maxCostUsd !== undefined && cost !== undefined && cost > limits.maxCostUsd;
  const over = overTokens || overCost;
  const overSinceTurn = over ? (state.overSinceTurn ?? turns) : undefined;
  const next: BudgetState = { tokens, cost, costBasis, turns, overSinceTurn };

  // Turn-based ceiling (from settings.defaultMaxTurns). When maxTurns is set, the
  // session cannot exceed it regardless of token/cost headroom.
  const grace = limits.graceTurns ?? DEFAULT_GRACE_TURNS;
  if (limits.maxTurns !== undefined) {
    if (turns > limits.maxTurns) {
      return {
        state: next,
        verdict: "abort",
        reason: `turns ${turns} > maxTurns ${limits.maxTurns}; hard abort at the turn ceiling`,
      };
    }
    if (turns + grace >= limits.maxTurns && !over) {
      return {
        state: next,
        verdict: "wrap-up",
        reason: `turns ${turns} + ${grace} grace >= maxTurns ${limits.maxTurns}; wrapping up at the next turn boundary`,
      };
    }
  }

  if (limits.maxTokens === UNLIMITED && limits.maxCostUsd === undefined && limits.maxTurns === undefined) {
    return { state: next, verdict: "ok" };
  }

  if (
    tokens < limits.maxTokens &&
    limits.maxTokens !== UNLIMITED &&
    tokens + Math.floor(1.2 * thisTurn) >= limits.maxTokens
  ) {
    return {
      state: next,
      verdict: "wrap-up",
      reason: `tokens ${tokens} + ${Math.floor(1.2 * thisTurn)} predicted >= maxTokens ${limits.maxTokens}; wrapping up at the next turn boundary`,
    };
  }

  if (!over) return { state: next, verdict: "ok" };

  const exceeded: string[] = [];
  if (overTokens) exceeded.push(`tokens ${tokens} > maxTokens ${limits.maxTokens}`);
  if (overCost) exceeded.push(`cost ${formatCost(cost)} > maxCostUsd ${formatCost(limits.maxCostUsd)}`);
  const figures = exceeded.join(", ");

  return { state: next, verdict: "abort", reason: `${figures}; hard abort at the ceiling` };
}

export function checkSessionBudget(
  state: BudgetState,
  limits: BudgetScope,
  reserved = 0,
): SessionVerdict {
  const committed = state.tokens + reserved;
  const overTokens = committed > limits.maxTokens;
  const overCost =
    limits.maxCostUsd !== undefined && state.cost !== undefined && state.cost > limits.maxCostUsd;
  const grace = limits.graceTurns ?? DEFAULT_GRACE_TURNS;
  const overTurns =
    limits.maxTurns !== undefined && state.turns + grace > limits.maxTurns;

  if (!overTokens && !overCost && !overTurns) return { allowed: true };

  const parts: string[] = [];
  if (overTokens) {
    parts.push(
      reserved === 0
        ? `${state.tokens} tokens > ${limits.maxTokens} (${MAX_TOKENS_FLAG})`
        : `${committed} tokens committed (${state.tokens} spent + ${reserved} reserved) > ${limits.maxTokens} (${MAX_TOKENS_FLAG})`,
    );
  }
  if (overCost) {
    parts.push(`${formatCost(state.cost)} > ${formatCost(limits.maxCostUsd)} (${MAX_COST_FLAG})`);
  }
  if (overTurns) {
    parts.push(`turns ${state.turns} + ${grace} grace >= maxTurns ${limits.maxTurns}`);
  }
  return { allowed: false, reason: `session budget exhausted: ${parts.join(", ")}; refusing to start` };
}

export function unenforcedCostCeiling(state: BudgetState, limits: BudgetScope): string | undefined {
  if (limits.maxCostUsd === undefined || state.cost !== undefined) return undefined;
  return `maxCostUsd ${formatCost(limits.maxCostUsd)} not enforced: cost=unavailable`;
}

export function serializeBudget(state: BudgetState): BudgetRecord {
  const record: BudgetRecord = {
    tokens: state.tokens,
    turns: state.turns,
    costBasis: state.costBasis,
  };
  if (state.cost !== undefined) record.cost = state.cost;
  if (state.overSinceTurn !== undefined) record.overSinceTurn = state.overSinceTurn;
  return record;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function parseBudgetState(value: unknown): { state: BudgetState } | { error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: "budget record must be an object" };
  }
  const record = value as Record<string, unknown>;

  const tokens = nonNegative(record.tokens);
  if (tokens === undefined) return { error: `budget record "tokens" must be a non-negative number` };

  const turns = nonNegative(record.turns);
  if (turns === undefined || !Number.isInteger(turns)) {
    return { error: `budget record "turns" must be a non-negative integer` };
  }

  const basis = record.costBasis;
  if (basis !== "billed" && basis !== "estimated" && basis !== "unavailable") {
    return { error: `budget record "costBasis" must be "billed", "estimated" or "unavailable"` };
  }

  let cost: number | undefined;
  if (basis !== "unavailable") {
    cost = nonNegative(record.cost);
    if (cost === undefined) return { error: `budget record "cost" must be a non-negative number` };
  }

  let overSinceTurn: number | undefined;
  if (record.overSinceTurn !== undefined && record.overSinceTurn !== null) {
    const parsed = nonNegative(record.overSinceTurn);
    if (parsed === undefined || !Number.isInteger(parsed)) {
      return { error: `budget record "overSinceTurn" must be a non-negative integer` };
    }
    overSinceTurn = parsed;
  }

  return { state: { tokens, cost, costBasis: basis, turns, overSinceTurn } };
}
