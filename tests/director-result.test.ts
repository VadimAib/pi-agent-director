/**
 * tests/director-result.test.ts — `director-result` tool body: unknown jobs, first-poll
 * allowance, and the repeat-poll guard. No host calls besides `pi.appendEntry` (cancel
 * path), which is faked.
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { executeDirectorResultTool } from "../src/director-result-tool.ts";
import {
  clearJobs,
  getJob,
  settleJob,
  setJob,
  type DirectorJob,
} from "../src/jobs.ts";
import type { BriefDetails } from "../src/result.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const pi = { appendEntry: vi.fn(), appendUsage: vi.fn() } as unknown as ExtensionAPI;

function runningJob(jobId: string): DirectorJob {
  return { status: "running", steps: [], startedAt: Date.now() };
}

const finished: BriefDetails = {
  label: "j-done",
  status: "ok",
  tokens: 7,
  maxTokens: 1000,
  cost: null,
  contextPercent: null,
  sessionFile: null,
  confinementLevel: null,
  isolated: null,
  sessionRemaining: null,
  truncated: false,
  text: "ok",
};

beforeEach(() => clearJobs());

describe("director-result", () => {
  it("unknown job explains why it is unknown", async () => {
    const out = await executeDirectorResultTool({ pi }, { jobId: "no-such-job" });
    expect(out.isError).toBe(true);
    expect(out.content[0]!.type).toBe("text");
    expect((out.content[0]! as { text: string }).text).toContain("unknown job");
    expect((out.content[0]! as { text: string }).text).toContain("already collected");
  });

  it("first poll of a running job is allowed; an immediate repeat is rejected", async () => {
    setJob("j1", runningJob("j1"));

    const first = await executeDirectorResultTool({ pi }, { jobId: "j1" });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ jobId: "j1", status: "running" });

    const second = await executeDirectorResultTool({ pi }, { jobId: "j1" });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toMatchObject({
      jobId: "j1",
      status: "running",
      repeated: true,
      pollCount: 2,
    });
    expect((second.content[0]! as { text: string }).text).toContain("already told not to poll");

    // Third poll increments again.
    const third = await executeDirectorResultTool({ pi }, { jobId: "j1" });
    expect(third.isError).toBe(true);
    expect(third.structuredContent).toMatchObject({
      jobId: "j1",
      status: "running",
      repeated: true,
      pollCount: 3,
    });
  });

  it("guard resets when the job completes: re-check returns the digest, not a repeat error", async () => {
    setJob("j2", runningJob("j2"));
    await executeDirectorResultTool({ pi }, { jobId: "j2" }); // first poll, remembered

    settleJob("j2", {
      status: "completed",
      result: finished,
      steps: [],
      startedAt: Date.now(),
      endedAt: Date.now(),
      durationMs: 0,
    });

    const out = await executeDirectorResultTool({ pi }, { jobId: "j2" });
    expect(out.isError).toBeFalsy();
    expect(out.structuredContent).toMatchObject({ status: "ok", text: "ok", tokens: 7 });
    // Collected once: the job is dropped from the store.
    expect(getJob("j2")).toBeUndefined();
  });

  it("cancelled job is removed from the store on collection", async () => {
    setJob("j3", { ...runningJob("j3"), status: "cancelled", steps: [] });
    const out = await executeDirectorResultTool({ pi }, { jobId: "j3" });
    expect(out.isError).toBe(true);
    expect(out.structuredContent).toMatchObject({ jobId: "j3", status: "cancelled" });
  });

  it("re-reading an already collected completed job reports unknown job", async () => {
    setJob("j4", { ...runningJob("j4"), status: "completed", result: finished, steps: [] });
    await executeDirectorResultTool({ pi }, { jobId: "j4" });

    const again = await executeDirectorResultTool({ pi }, { jobId: "j4" });
    expect(again.isError).toBe(true);
    expect((again.content[0]! as { text: string }).text).toContain("unknown job");
  });
});
