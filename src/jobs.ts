/**
 * jobs.ts — background job store.
 *
 * Pure state management for background `director` jobs: the in-memory `jobs` map,
 * job lifecycle (start / settle / cancel / delete / restore), and id generation.
 * No host API calls — persistence is performed by the caller (`src/index.ts`) through
 * `src/records.ts`. No UI access — widget clearing is done by the caller through
 * `src/live.ts`.
 */

import type { BriefDetails } from "./result.ts";
import type { BriefOutcome } from "./result.ts";
import type { ChildClient } from "./runner.ts";

/** One background job's mutable state. */
export interface DirectorJob {
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  result?: BriefDetails;
  content?: string;
  error?: string;
  steps: BriefOutcome[];
  sessionFile?: string;
  confinementLevel?: string;
  label?: string;
  tokens?: number;
  cost?: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  reported?: boolean;
  controller?: AbortController;
  labels?: string[];
  /** Iterate-until criterion handed via steer; evaluated after each step. */
  criterion?: string;
  /** The steer task queued for the next iteration (newTask command). */
  steerTask?: string;
  /** Agent name used to start the job, so steer iterations can re-run the same agent. */
  agent?: string;
  /** The RpcClient for this job, captured at spawn time so steer commands can be
   *  delivered across processes (cancel via abort, newTask via followUp). */
  client?: ChildClient;
}

/** Cap on in-memory background jobs to prevent unbounded growth. */
export const MAX_JOBS = 1000;

const jobsMap = new Map<string, DirectorJob>();

export function generateJobId(): string {
  return `director-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function setJob(jobId: string, job: DirectorJob): void {
  jobsMap.set(jobId, job);
}

/**
 * Finish a job unless the caller cancelled it. A cancelled job must not come back as
 * `completed` when its last child finally returns. Returns `false` if the job was
 * already cancelled (caller should bail out).
 */
export function settleJob(jobId: string, patch: DirectorJob): boolean {
  if (jobsMap.get(jobId)?.status === "cancelled") return false;
  jobsMap.set(jobId, patch);
  return true;
}

export function getJob(jobId: string): DirectorJob | undefined {
  return jobsMap.get(jobId);
}

export function deleteJob(jobId: string): void {
  jobsMap.delete(jobId);
}

export function getRunningJobs(): [string, DirectorJob][] {
  return [...jobsMap.entries()].filter(([, job]) => job.status === "running");
}

export function jobsSize(): number {
  return jobsMap.size;
}

export function takeUnreported(): Array<{ jobId: string; job: DirectorJob }> {
  const ready: Array<{ jobId: string; job: DirectorJob }> = [];
  for (const [jobId, job] of jobsMap.entries()) {
    if (job.reported === true) continue;
    if (job.status !== "completed" && job.status !== "failed") continue;
    job.reported = true;
    ready.push({ jobId, job });
  }
  return ready;
}

export function deleteOldestJob(): void {
  const oldest = jobsMap.keys().next().value;
  if (oldest !== undefined) jobsMap.delete(oldest);
}

export function allJobs(): [string, DirectorJob][] {
  return [...jobsMap.entries()];
}

export interface DirectorJobRecord {
  jobId: string;
  status: string;
  sessionFile?: string;
  label?: string;
  tokens?: number;
  cost?: number;
  durationMs?: number;
  error?: string;
  criterion?: string;
  steerTask?: string;
  agent?: string;
}

/**
 * Restore background jobs from the branch. A job recorded as `running` was cut off by
 * the restart and is reported as `interrupted`, never as still running.
 */
export function restoreJobs(records: readonly DirectorJobRecord[]): void {
  for (const record of records) {
    const status = record.status === "running" ? "interrupted" : (record.status as DirectorJob["status"]);
    jobsMap.set(record.jobId, {
      status,
      steps: [],
      reported: true,
      ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
      ...(record.label === undefined ? {} : { label: record.label }),
      ...(record.tokens === undefined ? {} : { tokens: record.tokens }),
      ...(record.cost === undefined ? {} : { cost: record.cost }),
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.criterion === undefined ? {} : { criterion: record.criterion }),
      ...(record.steerTask === undefined ? {} : { steerTask: record.steerTask }),
      ...(record.agent === undefined ? {} : { agent: record.agent }),
    });
  }
}

export function clearJobs(): void {
  jobsMap.clear();
}
