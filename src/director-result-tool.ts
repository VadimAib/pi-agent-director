/**
 * director-result-tool.ts — the `director-result` tool's execution body, extracted from
 * `index.ts` (Q104/Q111). It reads the job store and returns a digest or a status; it
 * never dispatches work.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { deleteJob, getJob, type DirectorJob } from "./jobs.ts";
import { clearStepWidget, deleteActiveJob } from "./live.ts";
import { appendJob } from "./records.ts";
import type { BriefDetails } from "./result.ts";

type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

/** The one piece of session state this tool needs. */
export interface DirectorResultRuntime {
  pi: ExtensionAPI;
}

/**
 * Repeat-poll guard. The first call on a running job already says "do not poll — you
 * will be woken with the digest"; a second identical check is a busy-wait loop, not a
 * legitimate check. The guard is per jobId and resets whenever the job leaves `running`:
 * terminal jobs are deleted from the store on first collection, so the next call
 * honestly reports "unknown job".
 */
interface PollEntry {
  status: DirectorJob["status"];
  at: number;
  count: number;
}
const recentPolls = new Map<string, PollEntry>();

/** A "running" poll is remembered this long; after it, one re-check is allowed again. */
const POLL_REMEMBER_MS = 5 * 60 * 1000;

/** How often the poll-guard map is swept for stale entries. */
const POLL_CLEANUP_INTERVAL_MS = 60 * 1000;

/** Sweep stale entries so the map cannot grow unboundedly for jobs that never finish
 *  and are never polled again. Best-effort: errors are swallowed, timer is unref'd. */
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [jobId, entry] of recentPolls.entries()) {
    if (now - entry.at > POLL_REMEMBER_MS) {
      recentPolls.delete(jobId);
    }
  }
}, POLL_CLEANUP_INTERVAL_MS);
cleanupTimer.unref?.();

export async function executeDirectorResultTool(
  runtime: DirectorResultRuntime,
  params: { jobId?: unknown; cancel?: unknown } | undefined,
): Promise<AgentToolResult<BriefDetails | Record<string, never>>> {
  const jobId = typeof params?.jobId === "string" ? params.jobId : undefined;
  if (jobId === undefined) {
    return {
      content: [{ type: "text", text: "director-result: a jobId is required" }],
      details: {},
      isError: true,
    };
  }

  const job = getJob(jobId);
  if (job === undefined) {
    return {
      content: [
        {
          type: "text",
          text: `director-result: unknown job "${jobId}" — the digest was already collected, the job was cancelled, or the session restarted. A background job is kept until its result is read once; after that it is removed from the store.`,
        },
      ],
      details: {},
      isError: true,
    };
  }

  // Cancel first: a job with no wall-clock ceiling otherwise runs until the budget stops
  // it, and a background job is not tied to the tool call's signal (Q76, Q77).
  if (params?.cancel === true) {
    if (job.status !== "running") {
      return {
        content: [{ type: "text", text: `director: job ${jobId} is not running (${job.status})` }],
        details: {},
        isError: true,
        structuredContent: { jobId, status: job.status } as unknown as StructuredContent,
      };
    }
    job.controller?.abort();
    job.status = "cancelled";
    delete job.controller;
    deleteActiveJob(jobId);
    clearStepWidget(job.labels);
    appendJob(runtime.pi, { jobId, status: "cancelled", at: Date.now() });
    return {
      content: [
        {
          type: "text",
          text: `director: job ${jobId} cancelled; ${job.steps.length} step(s) had finished`,
        },
      ],
      details: {},
      structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
    };
  }

  if (job.status === "running") {
    const previous = recentPolls.get(jobId);
    const now = Date.now();
    if (
      previous !== undefined &&
      previous.status === "running" &&
      now - previous.at < POLL_REMEMBER_MS
    ) {
      previous.count += 1;
      recentPolls.set(jobId, previous);
      return {
        content: [
          {
            type: "text",
            text: `director: job ${jobId} is still running. You already have the instruction: do not poll. The digest arrives automatically as a wake-up message when the job finishes — end your turn and wait for it instead of checking again.`,
          },
        ],
        details: {},
        isError: true,
        structuredContent: {
          jobId,
          status: "running",
          repeated: true,
          pollCount: previous.count,
        } as unknown as StructuredContent,
      };
    }
    recentPolls.set(jobId, { status: "running", at: now, count: 1 });
    return {
      content: [
        {
          type: "text",
          text: `director: job ${jobId} is still running. The digest will be delivered automatically as a wake-up message when the job finishes — do not poll director-result, end your turn and wait.`,
        },
      ],
      details: {},
      structuredContent: { jobId, status: "running" } as unknown as StructuredContent,
    };
  }

  // Interrupted: the parent restarted mid-run, so nothing will ever finish it (Q72).
  if (job.status === "interrupted") {
    deleteJob(jobId);
    recentPolls.delete(jobId);
    const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
    return {
      content: [
        {
          type: "text",
          text: `director: job ${jobId} was interrupted by a restart${where}`,
        },
      ],
      details: {},
      isError: true,
      structuredContent: {
        jobId,
        status: "interrupted",
        sessionFile: job.sessionFile ?? null,
      } as unknown as StructuredContent,
    };
  }

  // Cancelled: the caller stopped it, so there is no digest to hand back (Q77).
  if (job.status === "cancelled") {
    deleteJob(jobId);
    recentPolls.delete(jobId);
    return {
      content: [
        {
          type: "text",
          text: `director: job ${jobId} was cancelled; ${job.steps.length} step(s) had finished`,
        },
      ],
      details: {},
      isError: true,
      structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
    };
  }

  // Completed or failed: hand back the result and drop the job from memory.
  deleteJob(jobId);
  recentPolls.delete(jobId);

  if (job.status === "failed") {
    return {
      content: [{ type: "text", text: `director: job ${jobId} failed: ${job.error ?? "unknown error"}` }],
      details: {},
      isError: true,
      structuredContent: { jobId, status: "failed", error: job.error ?? "unknown error" } as unknown as StructuredContent,
    };
  }

  // A job restored from the branch has metadata but no digest (Q72): the child's own
  // session file holds the conversation, so point at it instead of pretending.
  if (job.result === undefined) {
    const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
    return {
      content: [
        {
          type: "text",
          text: `director: job ${jobId} completed before the restart; digest not retained${where}`,
        },
      ],
      details: {},
      structuredContent: {
        jobId,
        status: "completed",
        sessionFile: job.sessionFile ?? null,
      } as unknown as StructuredContent,
    };
  }

  const result = job.result!;
  return {
    content: [{ type: "text", text: job.content ?? result.text ?? "" }],
    details: result,
    structuredContent: result as unknown as StructuredContent,
  };
}
