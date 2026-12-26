/**
 * tests/director-tool.test.ts — `executeDirectorTool` body: unknown-agent rejection and the
 * background `accepted` envelope. The `steer`/`cancel` job-control path is exercised by
 * `tests/steer.test.ts`; here we only assert the dispatch envelope.
 *
 * Mocked modules: `live.ts` (widget, no host UI in the test process), `skills.ts`
 * (filesystem-free), `runner.ts` (no child spawn), `jobs.ts` (in-memory store is real,
 * but we only need `setJob`/`generateJobId`), `records.ts`/`output-file.ts` (no host
 * calls, no temp files).
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { executeDirectorTool } from "../src/director-tool.ts";
import { emptyBudget } from "../src/budget.ts";
import type { AgentConfig } from "../src/agents.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// --------------------------------------------------------------------- module mocks

vi.mock("../src/live.ts", () => ({
  setUIContext: vi.fn(),
  setSessionLimits: vi.fn(),
  onStepStart: vi.fn(),
  onStepEnd: vi.fn(),
  renderStepWidget: vi.fn(),
  startStepTicker: vi.fn(),
  setActiveJob: vi.fn(),
  setStepTokens: vi.fn(),
  clearStepWidget: vi.fn(),
  deleteActiveJob: vi.fn(),
  setSessionSpent: vi.fn(),
}));

vi.mock("../src/skills.ts", () => ({
  discoverSkills: () => ({ skills: [], diagnostics: [] }),
}));

vi.mock("../src/runner.ts", () => ({
  createClient: vi.fn(async () => ({ client: {} as never })),
  runChild: vi.fn(async () => ({
    status: "ok",
    text: "digest",
    tokens: 5,
    cost: undefined,
    contextPercent: undefined,
    sessionFile: undefined,
    durationMs: 10,
  })),
  splitModel: (model: string) => {
    const slash = model.indexOf("/");
    return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
  },
  inheritedModel: () => undefined,
}));

vi.mock("../src/jobs.ts", () => {
  const jobsMap = new Map<string, { status: string }>();
  return {
    MAX_JOBS: 1000,
    generateJobId: () => "director-test-job-1",
    setJob: vi.fn((_id: string, job: { status: string }) => jobsMap.set(_id, job)),
    getJob: vi.fn((id: string) => jobsMap.get(id)),
    deleteJob: vi.fn((id: string) => jobsMap.delete(id)),
    jobsSize: vi.fn(() => jobsMap.size),
    allJobs: vi.fn(() => [...jobsMap.entries()]),
    settleJob: vi.fn(() => true),
    clearJobs: vi.fn(() => jobsMap.clear()),
  };
});

vi.mock("../src/records.ts", () => ({
  appendJob: vi.fn(),
  appendStepEntry: vi.fn(),
  appendFinalEntry: vi.fn(),
  appendBudget: vi.fn(),
  appendChildUsage: vi.fn(),
}));

vi.mock("../src/output-file.ts", () => ({
  createOutputFilePath: () => "/tmp/job.output",
  writeInitialEntry: vi.fn(),
  cleanupOutputFile: vi.fn(),
}));

// --------------------------------------------------------------------- fixtures

const agent: AgentConfig = {
  name: "worker",
  description: "worker agent",
  tools: ["read", "grep"],
  promptMode: "replace",
  extensions: true,
  skills: true,
  systemPrompt: "you are a worker",
  source: "project",
  filePath: "/agents/worker.md",
};

function runtime(overrides: Record<string, unknown> = {}) {
  const pi = {
    events: { emit: vi.fn() },
    getFlag: () => undefined,
    appendUsage: vi.fn(),
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/project",
    sessionManager: { getSessionId: () => "session-1" },
    thinkingLevel: undefined,
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    agents: [agent],
    sessionCounter: { state: emptyBudget(), reserved: 0 },
    sessionLimits: { maxTokens: Infinity },
    concurrency: 4,
    lastUserPrompt: "",
    budgetError: undefined,
    scheduleReport: vi.fn(),
    extensionEntry: "/index.ts",
    allowKernel: false,
    confinement: undefined,
    argsWereNormalized: false,
    ...overrides,
  };
}

describe("executeDirectorTool — unknown agent", () => {
  it("rejects an unknown agent and names the available set", async () => {
    const out = await executeDirectorTool(
      runtime(),
      { task: "do it", agent: "scout" },
      undefined,
      undefined,
    );

    expect(out.isError).toBe(true);
    const text = (out.content[0]! as { text: string }).text;
    expect(text).toContain("unknown agent");
    expect(text).toContain("scout");
    expect(text).toContain("worker");
  });
});

describe("executeDirectorTool — background envelope", () => {
  it("returns accepted with endTurn and does not block the parent turn", async () => {
    const out = await executeDirectorTool(
      runtime(),
      { tasks: [{ task: "gather", agent: "worker" }] },
      undefined,
      undefined,
    );

    expect(out.isError).toBeFalsy();
    expect(out.structuredContent).toMatchObject({
      jobId: "director-test-job-1",
      status: "accepted",
      endTurn: true,
    });
    const text = (out.content[0]! as { text: string }).text;
    expect(text).toContain("started (background)");
  });
});
