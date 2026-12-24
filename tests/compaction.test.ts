/**
 * tests/compaction.test.ts — Fork T7: compaction events must not reset the session
 * budget counter; the ceiling continues to apply after compaction.
 *
 * Mirrors the brief pattern: `compaction_end` events carry usage totals that must be
 * folded into the session spend, not discarded. After compaction, `ctx=` drops but
 * the spend ceiling remains.
 */

import { describe, expect, it } from "vitest";
import { compactionUsage } from "../src/runner.ts";
import { emptyBudget, recordUsage, type BudgetScope, type UsageTotals } from "../src/budget.ts";

function makeCompactionEvent(tokens: number): unknown {
  return {
    type: "compaction_end",
    aborted: false,
    result: {
      usage: {
        input: tokens,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: tokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
}

function makeAbortedCompactionEvent(): unknown {
  return {
    type: "compaction_end",
    aborted: true,
    result: {
      usage: {
        input: 1000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
}

describe("compaction (Fork T7)", () => {
  it("extracts usage from compaction_end events", () => {
    const usage = compactionUsage(makeCompactionEvent(5000));
    expect(usage).toBeDefined();
    expect(usage!.totalTokens).toBe(5000);
    expect(usage!.input).toBe(5000);
  });

  it("returns undefined for aborted compaction", () => {
    const usage = compactionUsage(makeAbortedCompactionEvent());
    expect(usage).toBeUndefined();
  });

  it("returns undefined for non-compaction events", () => {
    const usage = compactionUsage({ type: "message_end", message: { role: "assistant", usage: { total_tokens: 100 } } });
    expect(usage).toBeUndefined();
  });

  it("compaction does not reset the session counter", () => {
    const sessionLimits: BudgetScope = { maxTokens: 100_000 };
    const counter = { state: emptyBudget(), reserved: 0 };

    // First usage: 10,000 tokens
    const first = compactionUsage(makeCompactionEvent(10_000));
    const r1 = recordUsage(counter.state, first!, sessionLimits);
    counter.state = r1.state;
    expect(counter.state.tokens).toBe(10_000);

    // Compaction event: another 5,000 tokens — must accumulate, not reset
    const second = compactionUsage(makeCompactionEvent(5_000));
    const r2 = recordUsage(counter.state, second!, sessionLimits);
    counter.state = r2.state;
    expect(counter.state.tokens).toBe(15_000);
  });

  it("budget ceiling still applies after compaction", () => {
    const sessionLimits: BudgetScope = { maxTokens: 10_000 };
    const counter = { state: emptyBudget(), reserved: 0 };

    // Use 9,000 tokens
    const first = compactionUsage(makeCompactionEvent(9_000));
    const r1 = recordUsage(counter.state, first!, sessionLimits);
    counter.state = r1.state;
    expect(counter.state.tokens).toBe(9_000);

    // Another 2,000 tokens via compaction — crosses the 10,000 ceiling
    const second = compactionUsage(makeCompactionEvent(2_000));
    const r2 = recordUsage(counter.state, second!, sessionLimits);
    counter.state = r2.state;
    expect(counter.state.tokens).toBe(11_000);
    expect(r2.verdict).toBe("abort");
  });

  it("usage totals have correct shape", () => {
    const usage: UsageTotals = {
      input: 3000,
      output: 2000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 5000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    expect(usage.totalTokens).toBe(5000);
    expect(usage.input).toBe(3000);
    expect(usage.output).toBe(2000);
  });
});
