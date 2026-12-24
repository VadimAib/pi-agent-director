/**
 * tests/subagents-api.test.ts — unit tests for the SubagentsAPI (Q6b).
 *
 * The API is published via Symbol.for("pi:service:agent-director") and provides
 * spawn / getRecord / listJobs / abort / steer / hasRunning. Module dependencies
 * (executePlan, createClient, jobs, records, steer) are mocked so each method can
 * be tested in isolation.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  publishSubagentsAPI,
  getSubagentsAPI,
  SUBAGENTS_API_KEY,
  createSubagentsAPI,
  type SubagentsAPI,
  type SubagentsRuntime,
  type SpawnOptions,
} from "../src/subagents-api.ts";
import { planDirector, executePlan } from "../src/tool.ts";
import { createClient, runChild } from "../src/runner.ts";
import {
  generateJobId,
  setJob,
  getJob,
  allJobs,
  settleJob,
  deleteJob,
} from "../src/jobs.ts";
import { appendJob } from "../src/records.ts";
import { deliverSteer, steerClients } from "../src/director-tool.ts";
import { publishSteer } from "../src/steer.ts";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("../src/tool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tool.ts")>();
  return {
    ...actual,
    executePlan: vi.fn(),
    planDirector: vi.fn(),
  };
});

vi.mock("../src/runner.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runner.ts")>();
  return {
    ...actual,
    createClient: vi.fn(),
    runChild: vi.fn(),
  };
});

vi.mock("../src/jobs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/jobs.ts")>();
  return {
    ...actual,
    generateJobId: vi.fn(() => "director-test-job-1"),
    setJob: vi.fn(),
    getJob: vi.fn(),
    allJobs: vi.fn((): [string, any][] => []),
    settleJob: vi.fn(() => true),
    deleteJob: vi.fn(),
  };
});

vi.mock("../src/records.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/records.ts")>();
  return {
    ...actual,
    appendJob: vi.fn(),
  };
});

vi.mock("../src/director-tool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/director-tool.ts")>();
  return {
    ...actual,
    deliverSteer: vi.fn(() => true),
    steerClients: new Map(),
  };
});

vi.mock("../src/steer.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/steer.ts")>();
  return {
    ...actual,
    publishSteer: vi.fn(),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRuntime(overrides: Partial<SubagentsRuntime> = {}): SubagentsRuntime {
  return {
    pi: {
      events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
      appendUsage: vi.fn(),
      getFlag: vi.fn(() => undefined),
    } as any,
    ctx: {
      cwd: "/project",
      sessionManager: { getSessionId: () => "session-123" },
      thinkingLevel: undefined,
    } as any,
    agents: [],
    sessionCounter: { state: { tokens: 0, cost: 0, costBasis: "billed", turns: 0, overSinceTurn: undefined }, reserved: 0 },
    sessionLimits: { maxTokens: Infinity },
    concurrency: 4,
    extensionEntry: "/index.ts",
    allowKernel: false,
    lastUserPrompt: "",
    skills: [],
    parentModel: undefined,
    scheduleReport: vi.fn(),
    ...overrides,
  };
}

function makeAgent(name = "worker"): any {
  return {
    name,
    description: `${name} agent`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: `/agents/${name}.md`,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("publishSubagentsAPI / getSubagentsAPI", () => {
  beforeEach(() => {
    delete (globalThis as any)[SUBAGENTS_API_KEY];
  });

  it("publishes and retrieves the API via Symbol.for", () => {
    const api: SubagentsAPI = {
      spawn: vi.fn(() => "job-1"),
      getRecord: vi.fn(),
      listJobs: vi.fn(() => []),
      abort: vi.fn(() => true),
      steer: vi.fn(() => true),
      hasRunning: vi.fn(() => false),
    };
    publishSubagentsAPI(api);
    expect(getSubagentsAPI()).toBe(api);
    expect((globalThis as any)[SUBAGENTS_API_KEY]).toBe(api);
  });

  it("returns undefined when nothing is published", () => {
    delete (globalThis as any)[SUBAGENTS_API_KEY];
    expect(getSubagentsAPI()).toBeUndefined();
  });

  it("Symbol key is director-specific (not gotgenes' pi-subagents:manager)", () => {
    expect(SUBAGENTS_API_KEY.description).toBe("pi:service:agent-director");
    expect(Symbol.keyFor(SUBAGENTS_API_KEY)).toBe("pi:service:agent-director");
  });
});

describe("createSubagentsAPI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (globalThis as any)[SUBAGENTS_API_KEY];
  });

  it("spawn creates a job and returns the jobId", async () => {
    vi.mocked(planDirector).mockReturnValue({
      plan: {
        mode: "single",
        steps: [{ agent: "worker", task: "do it", label: "worker-1" }],
      },
    } as any);

    vi.mocked(executePlan).mockResolvedValue({
      outcomes: [{ label: "worker-1", status: "ok", tokens: 100, text: "done" }],
      sessionState: { tokens: 100, cost: 0, costBasis: "billed", turns: 1 },
    } as any);

    vi.mocked(createClient).mockResolvedValue({
      client: { start: vi.fn(), stop: vi.fn() } as any,
    } as any);

    const runtime = makeRuntime({
      agents: [makeAgent()],
    });
    const api = createSubagentsAPI(runtime);

    const jobId = api.spawn({ task: "do it" });

    expect(jobId).toBe("director-test-job-1");
    expect(setJob).toHaveBeenCalled();
    expect(appendJob).toHaveBeenCalledWith(
      runtime.pi,
      { jobId: "director-test-job-1", status: "running", at: expect.any(Number) },
    );
  });

  it("spawn throws when planDirector rejects", () => {
    vi.mocked(planDirector).mockReturnValue({ error: "bad task" } as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(() => api.spawn({ task: "" })).toThrow("subagents: spawn failed");
  });

  it("getRecord returns the job record", () => {
    const job = { status: "running", steps: [], label: "worker-1", agent: "worker", tokens: 100 };
    vi.mocked(getJob).mockReturnValue(job as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    const record = api.getRecord("job-1");
    expect(record).toMatchObject({ jobId: "job-1", status: "running", label: "worker-1", agent: "worker", tokens: 100 });
  });

  it("getRecord returns undefined for unknown job", () => {
    vi.mocked(getJob).mockReturnValue(undefined);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.getRecord("unknown")).toBeUndefined();
  });

  it("listJobs returns all jobs", () => {
    const jobs = [
      ["job-1", { status: "running", label: "a", agent: "worker", tokens: 10 }],
      ["job-2", { status: "completed", label: "b", agent: "scout", tokens: 20 }],
    ];
    vi.mocked(allJobs).mockReturnValue(jobs as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    const list = api.listJobs();
    expect(list).toHaveLength(2);
    expect(list[0]!.jobId).toBe("job-1");
    expect(list[1]!.jobId).toBe("job-2");
  });

  it("abort stops a running job and returns true", () => {
    const abortMock = vi.fn();
    const job: any = {
      status: "running",
      controller: { abort: abortMock },
      steps: [],
      label: "worker-1",
    };
    vi.mocked(getJob).mockReturnValue(job);
    vi.mocked(setJob).mockImplementation(() => {});

    const runtime = makeRuntime({ pi: { events: { emit: vi.fn() }, appendUsage: vi.fn() } as any });
    const api = createSubagentsAPI(runtime);

    const result = api.abort("job-1");
    expect(result).toBe(true);
    expect(abortMock).toHaveBeenCalled();
    expect(job.status).toBe("cancelled");
    expect(publishSteer).toHaveBeenCalled();
    expect(deliverSteer).toHaveBeenCalledWith("job-1", expect.objectContaining({ type: "cancel" }));
  });

  it("abort returns false for unknown job", () => {
    vi.mocked(getJob).mockReturnValue(undefined);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.abort("unknown")).toBe(false);
  });

  it("abort returns false for non-running job", () => {
    vi.mocked(getJob).mockReturnValue({ status: "completed" } as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.abort("job-1")).toBe(false);
  });

  it("steer delivers newTask to a running job", () => {
    const job: any = { status: "running", steps: [] };
    vi.mocked(getJob).mockReturnValue(job);

    const runtime = makeRuntime({ pi: { events: { emit: vi.fn() } } as any });
    const api = createSubagentsAPI(runtime);

    const result = api.steer("job-1", "new task");
    expect(result).toBe(true);
    expect(publishSteer).toHaveBeenCalled();
    expect(deliverSteer).toHaveBeenCalledWith("job-1", expect.objectContaining({ type: "newTask", task: "new task" }));
    expect(job.steerTask).toBe("new task");
  });

  it("steer returns false for unknown job", () => {
    vi.mocked(getJob).mockReturnValue(undefined);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.steer("unknown", "task")).toBe(false);
  });

  it("hasRunning returns true when a job is running", () => {
    vi.mocked(allJobs).mockReturnValue([
      ["job-1", { status: "running" }],
      ["job-2", { status: "completed" }],
    ] as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.hasRunning()).toBe(true);
  });

  it("hasRunning returns false when no job is running", () => {
    vi.mocked(allJobs).mockReturnValue([
      ["job-1", { status: "completed" }],
    ] as any);

    const runtime = makeRuntime();
    const api = createSubagentsAPI(runtime);

    expect(api.hasRunning()).toBe(false);
  });
});
