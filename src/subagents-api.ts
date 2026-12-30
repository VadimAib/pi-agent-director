/**
 * src/subagents-api.ts — SubagentsAPI published via Symbol.for("pi:service:agent-director").
 *
 * Cross-extension API following the gotgenes pattern: publishSubagentsAPI() /
 * getSubagentsAPI() on globalThis. The key is director-specific
 * (`pi:service:agent-director`, not gotgenes' `pi-subagents:manager`) so the two
 * packages never collide.
 *
 * Methods:
 *   spawn(options)   — start a background director job, return jobId
 *   getRecord(jobId) — snapshot of a job's state
 *   listJobs()       — all tracked jobs, most recent first
 *   abort(jobId)     — stop a running job; false if not found
 *   steer(jobId, task) — hand a running job a new task; false if not found
 *   hasRunning()     — whether any job is running
 *
 * The existing pi.events steer channel is kept as an addition, not a replacement.
 */

import type { AgentConfig, ConfinementLevel } from "./agents.ts";
import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import { emptyBudget, resolveBudget, type BudgetScope } from "./budget.ts";
import { appendJob } from "./records.ts";
import {
  deleteJob,
  generateJobId,
  getJob,
  allJobs,
  setJob,
  settleJob,
  type DirectorJob,
} from "./jobs.ts";
import { executePlan, type DirectorPlan, type DispatchDeps, type SessionCounter } from "./tool.ts";
import { planDirector } from "./tool.ts";
import { runChild, createClient } from "./runner.ts";
import { planSkills } from "./skills.ts";
import { deliverSteer, steerClients } from "./director-tool.ts";
import { publishSteer, type SteerCommand } from "./steer.ts";
import type { BriefOutcome, BriefDetails } from "./result.ts";

const VALID_CONFINEMENT: ReadonlySet<ConfinementLevel> = new Set([
  "none",
  "policy",
  "kernel",
]);

function positiveInt(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`subagents: "${field}" must be a positive integer`);
  }
}

function positiveNumber(value: unknown, field: string): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`subagents: "${field}" must be a positive number`);
  }
}

/** Validate `spawn` options before planning. Throws on malformed arguments so
 *  callers (other extensions through the cross-extension API) fail fast instead
 *  of dispatching an unusable job. */
export function validateSpawnOptions(options: SpawnOptions): void {
  positiveInt(options.maxTokens, "maxTokens");
  positiveNumber(options.maxCostUsd, "maxCostUsd");
  positiveInt(options.timeoutMs, "timeoutMs");
  if (
    options.confinement !== undefined &&
    !VALID_CONFINEMENT.has(options.confinement)
  ) {
    throw new Error(
      'subagents: "confinement" must be one of "none", "policy", "kernel"',
    );
  }
  if (options.cwd !== undefined && typeof options.cwd !== "string") {
    throw new Error('subagents: "cwd" must be a string');
  }
  if (options.noContextFiles !== undefined && typeof options.noContextFiles !== "boolean") {
    throw new Error('subagents: "noContextFiles" must be a boolean');
  }
}

export const SUBAGENTS_API_KEY = Symbol.for("pi:service:agent-director");

export interface SubagentRecord {
  jobId: string;
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  label?: string;
  agent?: string;
  tokens?: number;
  cost?: number;
  durationMs?: number;
  sessionFile?: string;
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface SpawnOptions {
  agent?: string;
  task: string;
  label?: string;
  cwd?: string;
  noContextFiles?: boolean;
  skills?: string[];
  model?: string;
  maxTokens?: number;
  maxCostUsd?: number;
  timeoutMs?: number;
  confinement?: ConfinementLevel;
}

export interface SubagentsAPI {
  /** Start a background director job. Returns the jobId immediately. */
  spawn(options: SpawnOptions): string;
  /** Get a snapshot of a job's current state. */
  getRecord(jobId: string): SubagentRecord | undefined;
  /** List all tracked jobs, most recent first. */
  listJobs(): SubagentRecord[];
  /** Abort a running job. Returns false if not found or not running. */
  abort(jobId: string): boolean;
  /** Hand a running job a new task (delivered via the child's followUp channel). */
  steer(jobId: string, task: string): boolean;
  /** Whether any job is currently running. */
  hasRunning(): boolean;
}

/** Publish a SubagentsAPI implementation on globalThis. */
export function publishSubagentsAPI(api: SubagentsAPI): void {
  (globalThis as Record<symbol, SubagentsAPI | undefined>)[SUBAGENTS_API_KEY] = api;
}

/** Retrieve the previously published SubagentsAPI, or undefined. */
export function getSubagentsAPI(): SubagentsAPI | undefined {
  return (globalThis as Record<symbol, SubagentsAPI | undefined>)[SUBAGENTS_API_KEY];
}

/** Protocol version for the typed cross-extension API envelope. */
export const API_VERSION = 1;

/** Typed envelope published alongside the raw Symbol.for API. */
export interface SubagentsAPIEnvelope {
  v: number;
  api: SubagentsAPI;
}

/** Publish the SubagentsAPI with a versioned envelope. The raw Symbol.for key is kept
 *  for backward compatibility; the versioned key lets consumers check the protocol. */
export function publishSubagentsAPIVersioned(api: SubagentsAPI): void {
  publishSubagentsAPI(api);
  (globalThis as Record<symbol, SubagentsAPIEnvelope | undefined>)[Symbol.for("pi:service:agent-director:v1")] = { v: API_VERSION, api };
}

/** Retrieve the versioned SubagentsAPI envelope, or undefined. */
export function getSubagentsAPIVersioned(): SubagentsAPIEnvelope | undefined {
  return (globalThis as Record<symbol, SubagentsAPIEnvelope | undefined>)[Symbol.for("pi:service:agent-director:v1")];
}

/** The runtime the SubagentsAPI needs; index.ts supplies it from the factory closure. */
export interface SubagentsRuntime {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  agents: AgentConfig[];
  sessionCounter: SessionCounter;
  sessionLimits: BudgetScope;
  concurrency: number;
  extensionEntry: string;
  allowKernel: boolean;
  confirmKernel?: (step: { label: string; agent: string; confinement?: string }) => Promise<boolean>;
  lastUserPrompt: string;
  /** Discovered skills (session-level, loaded once). */
  skills: Skill[];
  /** The model a child inherits: the parent's physical model. */
  parentModel: { provider: string; model: string } | undefined;
  /** Schedule a wake-up digest delivery when a job finishes. */
  scheduleReport: () => void;
}

/** Create a SubagentsAPI bound to the given runtime. */
export function createSubagentsAPI(runtime: SubagentsRuntime): SubagentsAPI {
  const {
    pi, ctx, agents, sessionCounter, sessionLimits, concurrency, extensionEntry,
    allowKernel, confirmKernel, lastUserPrompt, skills, parentModel, scheduleReport,
  } = runtime;

  function jobRecord(jobId: string, job: DirectorJob): SubagentRecord {
    return {
      jobId,
      status: job.status,
      ...(job.label === undefined ? {} : { label: job.label }),
      ...(job.agent === undefined ? {} : { agent: job.agent }),
      ...(job.tokens === undefined ? {} : { tokens: job.tokens }),
      ...(job.cost === undefined ? {} : { cost: job.cost }),
      ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }),
      ...(job.sessionFile === undefined ? {} : { sessionFile: job.sessionFile }),
      ...(job.error === undefined ? {} : { error: job.error }),
      ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
      ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
    };
  }

  /** Build dispatch deps for a single background job. */
  function makeDeps(
    onStep: (outcome: BriefOutcome, index: number, total: number) => void,
    onUsage: (label: string, tokens: number, index: number, total: number) => void,
    abort: AbortSignal,
    jobId: string,
  ): DispatchDeps {
    return {
      cwd: ctx.cwd,
      sessionLimits,
      sessionCounter,
      maxConcurrent: concurrency,
      signal: abort,
      resolveAgent: (name) => agents.find((agent) => agent.name === name),
      skillPointers: (agent, callSkills) =>
        planSkills(skills, agent.skills, callSkills, lastUserPrompt).pointers,
      noSkills: (agent, callSkills) =>
        planSkills(skills, agent.skills, callSkills, lastUserPrompt).disabled,
      createClient: async (
        agent,
        cwd,
        parent,
        extensionPath,
        modelOverride,
        noSkills,
        confinement,
        isolated,
        _jobId,
        noContextFiles = false,
      ) => {
        const result = await createClient(
          agent,
          cwd ?? ctx.cwd,
          parent ?? {
            ...(parentModel === undefined ? {} : { model: parentModel }),
            ...(ctx.thinkingLevel === undefined ? {} : { thinking: ctx.thinkingLevel }),
          },
          extensionPath ?? extensionEntry,
          modelOverride,
          noSkills,
          confinement,
          isolated,
          jobId,
          noContextFiles,
        );
        steerClients.set(jobId, result.client);
        return result;
      },
      runChild,
      onStep,
      onUsage,
      allowKernel,
      ...(confirmKernel === undefined
        ? {}
        : { confirmKernel: confirmKernel as (step: { label: string; agent: string; confinement?: string }) => Promise<boolean> }),
      now: () => Date.now(),
    };
  }

  function spawn(options: SpawnOptions): string {
    validateSpawnOptions(options);
    const jobId = generateJobId();

    const planned = planDirector(
      { task: options.task, agent: options.agent, label: options.label },
      "worker",
    );
    if ("error" in planned) {
      throw new Error(`subagents: spawn failed: ${planned.error}`);
    }
    const plan = planned.plan;
    const step = plan.steps[0]!;
    if (options.cwd !== undefined) step.cwd = options.cwd;
    if (options.noContextFiles !== undefined) step.noContextFiles = options.noContextFiles;

    const jobSteps: BriefOutcome[] = [];
    const controller = new AbortController();
    const startedAt = Date.now();

    setJob(jobId, {
      status: "running",
      steps: jobSteps,
      controller,
      labels: [step.label],
      agent: step.agent,
      startedAt,
    });
    appendJob(pi, { jobId, status: "running", at: startedAt });

    // Dispatch in the background; the caller gets the jobId immediately.
    void (async () => {
      const deps = makeDeps(
        (outcome) => {
          jobSteps.push(outcome);
          const job = getJob(jobId);
          if (job) job.steps = jobSteps;
        },
        (_label, _tokens, _index, _total) => {
          // Live token updates are a no-op for the SubagentsAPI path.
        },
        controller.signal,
        jobId,
      );

      try {
        const result = await executePlan(plan, deps);
        const endedAt = Date.now();

        if (result.refused !== undefined) {
          if (!settleJob(jobId, { status: "failed", error: result.refused, steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
          appendJob(pi, { jobId, status: "failed", error: result.refused, durationMs: endedAt - startedAt, at: endedAt });
          return;
        }

        const blocks: string[] = [];
        for (const outcome of result.outcomes) {
          blocks.push(outcome.text);
        }
        const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
        if (!settleJob(jobId, {
          status: "completed",
          result: { ...formatOutcome(lastOutcome), text: blocks.join("\n\n") } as BriefDetails,
          steps: jobSteps,
          content: blocks.join("\n\n"),
          startedAt,
          endedAt,
          durationMs: endedAt - startedAt,
        })) return;
        appendJob(pi, {
          jobId,
          status: "completed",
          label: lastOutcome.label,
          tokens: lastOutcome.tokens,
          ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
          durationMs: endedAt - startedAt,
          ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
          at: endedAt,
        });
        scheduleReport();
      } catch (error) {
        const endedAt = Date.now();
        if (!settleJob(jobId, { status: "failed", error: String(error), steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
        appendJob(pi, { jobId, status: "failed", error: String(error), durationMs: endedAt - startedAt, at: endedAt });
      }
    })();

    return jobId;
  }

  function formatOutcome(outcome: BriefOutcome): Record<string, unknown> {
    return {
      label: outcome.label,
      status: outcome.status,
      durationMs: outcome.durationMs ?? null,
      tokens: outcome.tokens,
      maxTokens: outcome.maxTokens === Infinity ? null : outcome.maxTokens,
      cost: outcome.cost ?? null,
      contextPercent: outcome.contextPercent ?? null,
      sessionFile: outcome.sessionFile ?? null,
      confinementLevel: outcome.confinementLevel ?? null,
      sessionRemaining: outcome.sessionRemaining ?? null,
      truncated: false,
      budgetReason: outcome.budgetReason ?? null,
      stopReason: outcome.stopReason ?? null,
      budgetSource: outcome.budgetSource ?? "none",
    };
  }

  function getRecord(jobId: string): SubagentRecord | undefined {
    const job = getJob(jobId);
    if (job === undefined) return undefined;
    return jobRecord(jobId, job);
  }

  function listJobs(): SubagentRecord[] {
    return allJobs().map(([jobId, job]) => jobRecord(jobId, job));
  }

  function abort(jobId: string): boolean {
    const job = getJob(jobId);
    if (job === undefined) return false;
    if (job.status !== "running") return false;
    job.controller?.abort();
    job.status = "cancelled";
    delete job.controller;
    setJob(jobId, job);
    const command: SteerCommand = { type: "cancel", jobId };
    publishSteer(pi.events, command);
    deliverSteer(jobId, command);
    appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
    return true;
  }

  function steer(jobId: string, task: string): boolean {
    const job = getJob(jobId);
    if (job === undefined) return false;
    if (job.status !== "running") return false;
    const command: SteerCommand = { type: "newTask", jobId, task };
    publishSteer(pi.events, command);
    deliverSteer(jobId, command);
    job.steerTask = task;
    setJob(jobId, job);
    return true;
  }

  function hasRunning(): boolean {
    return allJobs().some(([, job]) => job.status === "running");
  }

  return { spawn, getRecord, listJobs, abort, steer, hasRunning };
}
