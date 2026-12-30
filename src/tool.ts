/**
 * tool.ts — schema, mode validation, dispatch. It never spawns a process itself: the
 * `runChild` it calls is injected, so the whole dispatch path can be exercised against a
 * fake client.
 *
 * Five modes, exactly one per call:
 *
 *   `task`   one child.
 *   `tasks`  up to 8 children, 4 at a time.
 *   `chain`  sequential; each step sees the previous step's text.
 *   `steer`  hand a running background job a new task (parent → child control).
 *   `cancel` stop a running background job.
 */

import type { AgentConfig, ConfinementLevel } from "./agents.ts";
import {
  CHILD_FIXED_COST_TOKENS,
  DEFAULT_CALL_BUDGET,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  checkSessionBudget,
  emptyBudget,
  resolveBudget,
  usageTokens,
  type BudgetScope,
  type BudgetState,
  type UsageTotals,
} from "./budget.ts";
import type { BriefOutcome } from "./result.ts";
import type {
  ChildClient,
  ParentDefaults,
  RunOutcome,
  RunRequest,
  SessionCounter,
} from "./runner.ts";
import type { ConfinementLevelWithUnavailable } from "./confinement.ts";
import { confineCwd } from "./permissions.ts";

export type DirectorMode = "single" | "tasks" | "chain" | "steer" | "cancel";

/** Four at a time, eight per call. */
export const MAX_CONCURRENT = 4;
export const MAX_STEPS = 8;

export const MAX_CONCURRENT_FLAG = "director-max-concurrent";
export const SYNC_FLAG = "director-sync";
export const ALLOW_KERNEL_FLAG = "director-allow-kernel";

export type { ConfinementLevel };

export function parseConfinementLevel(value: unknown, where: string): { level: ConfinementLevel } | { error: string } {
  if (value !== "none" && value !== "policy" && value !== "kernel") {
    return { error: `${where} must be "none", "policy" or "kernel"` };
  }
  return { level: value };
}

/** Mutex serializing writer steps in `tasks[]` mode. */
let writerLock: Promise<RunOutcome | undefined> = Promise.resolve(undefined);

function isWriterAgent(agent: AgentConfig): boolean {
  const tools = agent.tools;
  if (tools === undefined) return true;
  return tools.includes("write") || tools.includes("edit") || tools.includes("bash");
}

export interface DirectorStep {
  agent: string;
  task: string;
  label: string;
  writes?: boolean;
  skills?: string[];
  model?: string;
  maxTokens?: number;
  maxCostUsd?: number;
  confinement?: ConfinementLevel;
  isolated?: boolean;
  /** Working directory for this child; defaults to the parent session's `cwd`. */
  cwd?: string;
  /** When true, pass `--no-context-files`/`-nc` to the child. Default false. */
  noContextFiles?: boolean;
}

export interface DirectorPlan {
  mode: DirectorMode;
  steps: DirectorStep[];
  skills?: string[];
  model?: string;
  maxTokens?: number;
  maxCostUsd?: number;
  timeoutMs?: number;
  confinement?: ConfinementLevel;
  /** Call-level isolation (mode `task`, `tasks`, `chain`): every step runs isolated
   *  unless a step overrides it; the agent's frontmatter applies when neither is set. */
  isolated?: boolean;
  steer?: { jobId: string; task: string; criterion?: string };
  cancel?: { jobId: string };
  /** Call-level label for a single `task` (mode `task`). */
  label?: string;
  /** Call-scoped context block prepended to the child prompt. */
  context?: string;
  /** Path to a prior session JSONL file to resume from. Requires `resumedStepIndex`. */
  resume?: string;
  /** Index of the step to reopen when resuming; requires `resume`. */
  resumedStepIndex?: number;
}

export interface DirectorJobControl {
  kind: "steer" | "cancel";
  jobId: string;
  task?: string;
}

export interface ExecutionResult {
  outcomes: BriefOutcome[];
  refused?: string;
  sessionState: BudgetState;
  jobControl?: DirectorJobControl;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseStep(
  raw: unknown,
  where: string,
  index: number,
  defaultAgent: string,
): { step: DirectorStep } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: `${where} must be an object` };
  }
  const entry = raw as Record<string, unknown>;

  const task = nonEmpty(entry.task);
  if (task === undefined) return { error: `${where}.task must be a non-empty string` };

  const agentRaw = entry.agent;
  const agent = agentRaw === undefined ? defaultAgent : nonEmpty(agentRaw);
  if (agent === undefined) return { error: `${where}.agent must be a non-empty string` };

  const labelRaw = entry.label;
  const label = labelRaw === undefined ? `${agent}-${index + 1}` : nonEmpty(labelRaw);
  if (label === undefined) return { error: `${where}.label must be a non-empty string` };

  const writesRaw = entry.writes;
  if (writesRaw !== undefined && typeof writesRaw !== "boolean") {
    return { error: `${where}.writes must be a boolean` };
  }

  const skillsRaw = entry.skills;
  let skills: string[] | undefined;
  if (skillsRaw !== undefined) {
    if (!Array.isArray(skillsRaw)) {
      return { error: `${where}.skills must be an array of skill names` };
    }
    const parsed: string[] = [];
    for (const [i, entry] of skillsRaw.entries()) {
      const name = nonEmpty(entry);
      if (name === undefined) {
        return { error: `${where}.skills[${i}] must be a non-empty string` };
      }
      parsed.push(name);
    }
    skills = parsed;
  }

  const modelRaw = entry.model;
  let model: string | undefined;
  if (modelRaw !== undefined) {
    model = nonEmpty(modelRaw);
    if (model === undefined) return { error: `${where}.model must be a non-empty string` };
  }

  const stepMaxTokensRaw = entry.maxTokens;
  let stepMaxTokens: number | undefined;
  if (stepMaxTokensRaw !== undefined) {
    stepMaxTokens = positiveInt(stepMaxTokensRaw);
    if (stepMaxTokens === undefined) {
      return { error: `${where}.maxTokens must be a positive integer` };
    }
  }

  const stepMaxCostUsdRaw = entry.maxCostUsd;
  let stepMaxCostUsd: number | undefined;
  if (stepMaxCostUsdRaw !== undefined) {
    stepMaxCostUsd = nonNegative(stepMaxCostUsdRaw);
    if (stepMaxCostUsd === undefined) {
      return { error: `${where}.maxCostUsd must be a non-negative number` };
    }
  }

  let stepConfinement: ConfinementLevel | undefined;
  if (entry.confinement !== undefined) {
    const parsed = parseConfinementLevel(entry.confinement, `${where}.confinement`);
    if ("error" in parsed) return { error: parsed.error };
    stepConfinement = parsed.level;
  }

  let stepIsolated: boolean | undefined;
  if (entry.isolated !== undefined && typeof entry.isolated !== "boolean") {
    return { error: `${where}.isolated must be a boolean` };
  }
  stepIsolated = entry.isolated;

  let stepCwd: string | undefined;
  if (entry.cwd !== undefined) {
    stepCwd = nonEmpty(entry.cwd);
    if (stepCwd === undefined) return { error: `${where}.cwd must be a non-empty string` };
  }

  let stepNoContextFiles: boolean | undefined;
  if (entry.noContextFiles !== undefined && typeof entry.noContextFiles !== "boolean") {
    return { error: `${where}.noContextFiles must be a boolean` };
  }
  stepNoContextFiles = entry.noContextFiles;

  return {
    step: {
      agent,
      task,
      label,
      ...(writesRaw === undefined ? {} : { writes: writesRaw }),
      ...(skills === undefined ? {} : { skills }),
      ...(model === undefined ? {} : { model }),
      ...(stepMaxTokens === undefined ? {} : { maxTokens: stepMaxTokens }),
      ...(stepMaxCostUsd === undefined ? {} : { maxCostUsd: stepMaxCostUsd }),
      ...(stepConfinement === undefined ? {} : { confinement: stepConfinement }),
      ...(stepIsolated === undefined ? {} : { isolated: stepIsolated }),
      ...(stepCwd === undefined ? {} : { cwd: stepCwd }),
      ...(stepNoContextFiles === undefined ? {} : { noContextFiles: stepNoContextFiles }),
    },
  };
}

function parseSteps(
  raw: unknown,
  field: "tasks" | "chain",
  defaultAgent: string,
): { steps: DirectorStep[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `"${field}" must be an array` };
  if (raw.length === 0) return { error: `"${field}" must not be empty` };
  if (raw.length > MAX_STEPS) {
    return { error: `"${field}" holds ${raw.length} steps; the ceiling is ${MAX_STEPS}` };
  }

  const steps: DirectorStep[] = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = parseStep(entry, `${field}[${index}]`, index, defaultAgent);
    if ("error" in parsed) return { error: parsed.error };
    steps.push(parsed.step);
  }
  const seenLabels = new Set<string>();
  for (const step of steps) {
    if (seenLabels.has(step.label)) {
      return { error: `duplicate step label "${step.label}" in "${field}"; labels must be unique` };
    }
    seenLabels.add(step.label);
  }
  return { steps };
}

export function planDirector(
  input: unknown,
  defaultAgent = "worker",
): { plan: DirectorPlan } | { error: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { error: "arguments must be an object" };
  }
  const args = input as Record<string, unknown>;

  const present = (["task", "tasks", "chain", "steer", "cancel"] as const).filter(
    (key) => args[key] !== undefined,
  );
  if (present.length === 0) {
    return { error: 'exactly one of "task", "tasks", "chain", "steer" or "cancel" is required' };
  }
  if (present.length > 1) {
    return { error: `"task", "tasks", "chain", "steer" and "cancel" are mutually exclusive; got ${present.join(", ")}` };
  }

  const modeRaw = present[0];
  if (modeRaw === undefined) {
    return { error: "internal error: no mode selected" };
  }
  const mode: DirectorMode = modeRaw === "task" ? "single" : modeRaw;

  let steps: DirectorStep[];
  let steer: DirectorPlan["steer"] | undefined;
  let cancel: DirectorPlan["cancel"] | undefined;

  if (mode === "single") {
    const task = nonEmpty(args.task);
    if (task === undefined) return { error: '"task" must be a non-empty string' };
    const agentRaw = args.agent;
    const agent = agentRaw === undefined ? defaultAgent : nonEmpty(agentRaw);
    if (agent === undefined) return { error: '"agent" must be a non-empty string' };
    const labelRaw = args.label;
    const label = labelRaw === undefined ? agent : nonEmpty(labelRaw);
    if (label === undefined) return { error: '"label" must be a non-empty string' };
    steps = [{ agent, task, label }];
  } else if (mode === "steer") {
    const raw = args.steer;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { error: '"steer" must be an object' };
    }
    const entry = raw as Record<string, unknown>;
    const jobId = nonEmpty(entry.jobId);
    if (jobId === undefined) return { error: 'steer.jobId must be a non-empty string' };
    const task = nonEmpty(entry.task);
    if (task === undefined) return { error: 'steer.task must be a non-empty string' };
    let criterion: string | undefined;
    const criterionRaw = entry.criterion;
    if (criterionRaw !== undefined) {
      criterion = nonEmpty(criterionRaw);
      if (criterion === undefined) return { error: 'steer.criterion must be a non-empty string' };
    }
    steer = { jobId, task, ...(criterion === undefined ? {} : { criterion }) };
    steps = [];
  } else if (mode === "cancel") {
    const raw = args.cancel;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { error: '"cancel" must be an object' };
    }
    const entry = raw as Record<string, unknown>;
    const jobId = nonEmpty(entry.jobId);
    if (jobId === undefined) return { error: 'cancel.jobId must be a non-empty string' };
    cancel = { jobId };
    steps = [];
  } else {
    const parsed = parseSteps(args[mode], mode, defaultAgent);
    if ("error" in parsed) return { error: parsed.error };
    steps = parsed.steps;
    if (mode === "chain" && steps.some((step) => step.writes !== undefined)) {
      return { error: '"writes" is only valid in "tasks"; "chain" is sequential' };
    }
  }

  const plan: DirectorPlan = { mode, steps, ...(steer === undefined ? {} : { steer }), ...(cancel === undefined ? {} : { cancel }) };

  // Call-level label for a single `task` (mode `task`).
  if (mode === "single" && args.label !== undefined) {
    const labelVal = nonEmpty(args.label);
    if (labelVal !== undefined) plan.label = labelVal;
  }

  if (args.skills !== undefined) {
    if (!Array.isArray(args.skills)) return { error: '"skills" must be an array of skill names' };
    const skills: string[] = [];
    for (const [index, entry] of args.skills.entries()) {
      const name = nonEmpty(entry);
      if (name === undefined) return { error: `skills[${index}] must be a non-empty string` };
      skills.push(name);
    }
    plan.skills = skills;
  }

  if (args.maxTokens !== undefined) {
    const maxTokens = positiveInt(args.maxTokens);
    if (maxTokens === undefined) return { error: '"maxTokens" must be a positive integer' };
    plan.maxTokens = maxTokens;
  }

  if (args.maxCostUsd !== undefined) {
    const maxCostUsd = nonNegative(args.maxCostUsd);
    if (maxCostUsd === undefined) return { error: '"maxCostUsd" must be a non-negative number' };
    plan.maxCostUsd = maxCostUsd;
  }

  if (args.model !== undefined) {
    const model = nonEmpty(args.model);
    if (model === undefined) return { error: '"model" must be a non-empty string' };
    plan.model = model;
  }

  if (args.timeoutMs !== undefined) {
    const timeoutMs = positiveInt(args.timeoutMs);
    if (timeoutMs === undefined) return { error: '"timeoutMs" must be a positive integer' };
    plan.timeoutMs = timeoutMs;
  }

  if (args.confinement !== undefined) {
    const parsed = parseConfinementLevel(args.confinement, '"confinement"');
    if ("error" in parsed) return { error: parsed.error };
    plan.confinement = parsed.level;
  }

  // Call-level isolation: applies to every step unless a step overrides it. String
  // "true"/"false" forms are repaired upstream by normalizeToolArgs, so a non-boolean
  // here is a genuine validation failure, not a serialisation quirk.
  if (args.isolated !== undefined) {
    if (typeof args.isolated !== "boolean") {
      return { error: '"isolated" must be a boolean' };
    }
    plan.isolated = args.isolated;
  }

  // Call-scoped context block prepended to the child prompt.
  if (args.context !== undefined) {
    const context = nonEmpty(args.context);
    if (context === undefined) return { error: '"context" must be a non-empty string' };
    plan.context = context;
  }

  // resume / resumedStepIndex: mutually dependent, index must be in range.
  if (args.resume !== undefined || args.resumedStepIndex !== undefined) {
    const resume = nonEmpty(args.resume);
    if (resume === undefined) return { error: '"resume" must be a non-empty string' };
    const resumedStepIndexRaw = args.resumedStepIndex;
    if (resumedStepIndexRaw === undefined || typeof resumedStepIndexRaw !== "number") {
      return { error: '"resumedStepIndex" is required when "resume" is set' };
    }
    if (!Number.isInteger(resumedStepIndexRaw) || resumedStepIndexRaw < 0) {
      return { error: '"resumedStepIndex" must be a non-negative integer' };
    }
    plan.resume = resume;
    plan.resumedStepIndex = resumedStepIndexRaw;

    const stepCount =
      plan.mode === "single" ? 1 : plan.mode === "tasks" || plan.mode === "chain"
        ? plan.steps.length
        : 0;
    if (stepCount > 0 && resumedStepIndexRaw >= stepCount) {
      return {
        error: `"resumedStepIndex" ${resumedStepIndexRaw} is out of range; ${plan.mode} has ${stepCount} step(s)`,
      };
    }
  }

  return { plan };
}

export interface DispatchDeps {
  cwd: string;
  sessionLimits: BudgetScope;
  sessionCounter?: SessionCounter;
  maxConcurrent?: number;
  resolveAgent(name: string): AgentConfig | undefined;
  skillPointers(agent: AgentConfig, callSkills: readonly string[] | undefined): string[];
  noSkills?(agent: AgentConfig, callSkills: readonly string[] | undefined): boolean;
  createClient(
    agent: AgentConfig,
    cwd?: string,
    parent?: ParentDefaults,
    extensionPath?: string,
    modelOverride?: string,
    noSkills?: boolean,
    confinement?: ConfinementLevelWithUnavailable,
    isolated?: boolean,
    jobId?: string,
    noContextFiles?: boolean,
  ): Promise<{ client: ChildClient; confinementLevel?: string; isolatedCwd?: string }>;
  runChild(request: RunRequest): Promise<RunOutcome>;
  confinementLevel?: ConfinementLevelWithUnavailable;
  allowKernel?: boolean;
  confirmKernel?: (step: DirectorStep) => Promise<boolean>;
  signal?: AbortSignal;
  /** The job id for this dispatch; handed to `createClient` so the child's rules file
   *  names it and the child's steer acknowledgements carry it. */
  jobId?: string;
  /** Path to the extension entry point. When the extension runs from a checkout
   *  (`pi -ne -e ./index.ts`), children must be spawned with `-ne --extension <path>`
   *  so they load the checkout copy instead of the installed npm package. */
  extensionEntry?: string;
  onStep?(outcome: BriefOutcome, index: number, total: number): void;
  onUsage?(label: string, tokens: number, index: number, total: number): void;
  now(): number;
  /** Path to a JSONL output file for this job; runChild writes entries to it. */
  outputFilePath?: string;
  /** The initial user prompt text, written as the first JSONL entry. */
  outputInitialPrompt?: string;
  /** Called when a `compaction_end` event is received from the child. */
  onCompaction?(usage: UsageTotals): void;
}

export function toOutcome(
  step: DirectorStep,
  run: RunOutcome,
  maxTokens: number,
  sessionRemaining: number | undefined,
  budgetSource: "call" | "session" | "agent" | "none",
): BriefOutcome {
  return {
    label: step.label,
    status: run.status,
    durationMs: run.durationMs,
    tokens: run.tokens,
    maxTokens,
    cost: run.cost,
    contextPercent: run.contextPercent,
    sessionFile: run.sessionFile,
    confinementLevel: run.confinementLevel,
    ...(run.isolated === undefined ? {} : { isolated: run.isolated }),
    sessionRemaining,
    budgetSource,
    ...(run.budgetReason === undefined ? {} : { budgetReason: run.budgetReason }),
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    ...(run.usage === undefined ? {} : { usage: run.usage }),
    text: run.text,
  };
}

async function pool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  async function lane(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  }

  const lanes = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: lanes }, () => lane()));
  return results;
}

async function withReservation<T>(
  counter: SessionCounter,
  amount: number,
  work: () => Promise<T>,
): Promise<T> {
  const reservedBefore = counter.reserved ?? 0;
  counter.reserved = reservedBefore + amount;
  try {
    return await work();
  } finally {
    counter.reserved = reservedBefore;
  }
}

export async function executePlan(plan: DirectorPlan, deps: DispatchDeps): Promise<ExecutionResult> {
  const outcomes: BriefOutcome[] = [];

  // steer / cancel are job-control operations, not child dispatch; the tool body handles them.
  if (plan.mode === "steer" || plan.mode === "cancel") {
    return {
      outcomes,
      sessionState: emptyBudget(),
      jobControl: { kind: plan.mode, jobId: (plan.steer ?? plan.cancel)!.jobId, task: plan.steer?.task },
    };
  }

  const sessionCounter: SessionCounter = deps.sessionCounter ?? { state: emptyBudget(), reserved: 0 };
  const sessionSpend = sessionCounter.state;
  const reserved = (): number => sessionCounter.reserved ?? 0;
  if (sessionCounter.reserved === undefined) sessionCounter.reserved = 0;

  const runStep = async (step: DirectorStep, task: string, index: number): Promise<BriefOutcome | { refused: string }> => {
    const agent = deps.resolveAgent(step.agent);
    if (agent === undefined) {
      return {
        label: step.label,
        status: "error",
        tokens: 0,
        maxTokens: 0,
        cost: undefined,
        contextPercent: undefined,
        sessionFile: undefined,
        text: `unknown agent "${step.agent}"`,
      };
    }

    const stepCwd = step.cwd ?? deps.cwd;
    if (step.cwd !== undefined) {
      const confined = confineCwd(stepCwd, deps.cwd);
      if (!confined.ok) {
        return { refused: confined.error };
      }
    }

    const callLimits = resolveBudget(
      DEFAULT_CALL_BUDGET,
      { maxTokens: agent.maxTokens, maxCostUsd: agent.maxCostUsd },
      {
        maxTokens: step.maxTokens ?? plan.maxTokens,
        maxCostUsd: step.maxCostUsd ?? plan.maxCostUsd,
      },
    );

    if (
      callLimits.maxTokens !== UNLIMITED &&
      deps.sessionLimits.maxTokens === UNLIMITED &&
      agent.maxTokens === undefined
    ) {
      return {
        refused: `maxTokens ${callLimits.maxTokens} set without session ceiling or agent max_tokens; refusing to self-impose a budget. Set --director-max-tokens or max_tokens in the agent frontmatter to opt in.`,
      };
    }

    const childCounter: SessionCounter = { state: emptyBudget(), reserved: 0 };

    const verdict = checkSessionBudget(sessionSpend, deps.sessionLimits, reserved());
    if (!verdict.allowed) return { refused: verdict.reason! };

    const remaining = deps.sessionLimits.maxTokens - sessionSpend.tokens - reserved();
    if (remaining < CHILD_FIXED_COST_TOKENS) {
      return {
        refused: `session budget exhausted: ${remaining} tokens left, below the ${CHILD_FIXED_COST_TOKENS}-token child fixed cost (${MAX_TOKENS_FLAG}); refusing to start`,
      };
    }

    const reservedBefore = reserved();
    sessionCounter.reserved = reservedBefore + CHILD_FIXED_COST_TOKENS;

    const effectiveMaxTokens = Math.min(callLimits.maxTokens, remaining);
    const effectiveCallLimits: BudgetScope = { ...callLimits, maxTokens: effectiveMaxTokens };

    const effectiveConfinement: ConfinementLevelWithUnavailable | undefined =
      deps.confinementLevel === "unavailable"
        ? "unavailable"
        : step.confinement ?? plan.confinement ?? agent.confinement ?? deps.confinementLevel;

    if (effectiveConfinement === "kernel") {
      if (deps.allowKernel === true) {
        // approved via flag
      } else if (agent.confinement === "kernel") {
        // agent-level opt-in
      } else if (deps.confirmKernel !== undefined) {
        const approved = await deps.confirmKernel(step);
        if (!approved) {
          return {
            label: step.label,
            status: "error",
            tokens: 0,
            maxTokens: 0,
            cost: undefined,
            contextPercent: undefined,
            sessionFile: undefined,
            text: `kernel confinement refused: the human declined the confirmation dialog`,
          };
        }
      } else {
        return {
          label: step.label,
          status: "error",
          tokens: 0,
          maxTokens: 0,
          cost: undefined,
          contextPercent: undefined,
          sessionFile: undefined,
          text: `kernel confinement requires --director-allow-kernel or agentAllowKernel=true`,
        };
      }
    }

    const runChildStep = async (): Promise<RunOutcome> => {
      const effectiveModel = step.model ?? plan.model;
      const callSkills =
        step.skills === undefined ? plan.skills : unionStringArrays(plan.skills, step.skills);
      const noSkills = deps.noSkills?.(agent, callSkills) ?? false;
      // Isolation precedence: step > call > agent frontmatter (mirrors `confinement`).
      // Isolation precedence: step > call > agent frontmatter (mirrors `confinement`).
      const effectiveIsolated = step.isolated ?? plan.isolated ?? agent.isolated ?? false;
      const { client, confinementLevel, isolatedCwd } = await deps.createClient(
        agent,
        stepCwd,
        undefined,
        deps.extensionEntry,
        effectiveModel,
        noSkills,
        effectiveConfinement,
        effectiveIsolated,
        deps.jobId,
        step.noContextFiles ?? false,
      );
      let stepLiveTokens = 0;
      return await deps.runChild({
        agent,
        task,
        cwd: stepCwd,
        callLimits: effectiveCallLimits,
        sessionLimits: deps.sessionLimits,
        counter: childCounter,
        ...(confinementLevel === undefined ? {} : { confinementLevel }),
        ...(plan.timeoutMs === undefined ? {} : { timeoutMs: plan.timeoutMs }),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
        ...(isolatedCwd === undefined ? {} : { isolatedCwd }),
        ...(deps.outputFilePath === undefined ? {} : { outputFilePath: deps.outputFilePath }),
        ...(deps.outputInitialPrompt === undefined ? {} : { outputInitialPrompt: deps.outputInitialPrompt }),
        ...(plan.context === undefined ? {} : { context: plan.context }),
        ...(plan.resume === undefined ? {} : { resume: plan.resume }),
        ...(deps.jobId === undefined ? {} : { jobId: deps.jobId }),
        isolated: effectiveIsolated,
        client,
        skillPointers: deps.skillPointers(agent, callSkills),
        onUsage: (usage) => {
          stepLiveTokens += usageTokens(usage);
          deps.onUsage?.(step.label, stepLiveTokens, index, plan.steps.length);
        },
      });
    };

    let run: RunOutcome;
    try {
      run = await withReservation(childCounter, CHILD_FIXED_COST_TOKENS, async () => {
        if (isWriterStep(step, agent)) {
          const previous = writerLock;
          const next = previous.then(runChildStep);
          writerLock = next.catch(() => undefined);
          await previous.catch(() => undefined);
          return next;
        }
        return runChildStep();
      });
    } finally {
      sessionCounter.reserved = reservedBefore;
    }

    sessionSpend.tokens += run.tokens;
    sessionSpend.turns += 1;
    if (run.cost === undefined) {
      sessionSpend.cost = undefined;
      sessionSpend.costBasis = "unavailable";
    } else if (sessionSpend.costBasis !== "unavailable") {
      sessionSpend.cost = (sessionSpend.cost ?? 0) + run.cost;
    }

    let budgetSource: "call" | "session" | "agent" | "none" = "none";
    if (step.maxTokens !== undefined || plan.maxTokens !== undefined) {
      budgetSource = "call";
    } else if (agent.maxTokens !== undefined) {
      budgetSource = "agent";
    } else if (deps.sessionLimits.maxTokens !== UNLIMITED) {
      budgetSource = "session";
    }

    return toOutcome(
      step,
      run,
      effectiveMaxTokens,
      deps.sessionLimits.maxTokens === UNLIMITED
        ? undefined
        : Math.max(0, deps.sessionLimits.maxTokens - sessionSpend.tokens - reserved()),
      budgetSource,
    );
  };

  if (plan.mode === "chain") {
    let previous = "";
    const startIndex = plan.resumedStepIndex ?? 0;
    for (const [index, step] of plan.steps.entries()) {
      if (index < startIndex) continue;
      const task = previous === "" ? step.task : `${step.task}\n\nPrevious step output:\n${previous}`;
      const result = await runStep(step, task, index);
      if ("refused" in result) return { outcomes, refused: result.refused, sessionState: sessionSpend };
      outcomes.push(result);
      deps.onStep?.(result, outcomes.length - 1, plan.steps.length);
      previous = result.text;
      if (deps.signal?.aborted === true) break;
    }
    return { outcomes, sessionState: sessionSpend };
  }

  const pending = plan.steps
    .map((step, index) => ({ step, index }))
    .filter(({ index }) => index >= (plan.resumedStepIndex ?? 0));
  const results = await pool(pending, deps.maxConcurrent ?? MAX_CONCURRENT, async ({ step, index }) => {
    const result = await runStep(step, step.task, index);
    if (!("refused" in result)) deps.onStep?.(result, index, plan.steps.length);
    return result;
  });
  for (const result of results) {
    if ("refused" in result) return { outcomes, refused: result.refused, sessionState: sessionSpend };
    outcomes.push(result);
  }
  return { outcomes, sessionState: sessionSpend };
}

function isWriterStep(step: DirectorStep, agent: AgentConfig): boolean {
  return step.writes ?? isWriterAgent(agent);
}

function unionStringArrays(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (a === undefined && b === undefined) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function asTaskObject(entry: unknown): unknown {
  if (typeof entry === "string" && entry.trim() !== "") return { task: entry.trim() };
  return entry;
}

/** Fields that are booleans in the schema. Models frequently serialize them as the
 *  strings "true"/"false"; strict validation would reject that, so the strings are
 *  repaired here, before `planDirector` runs. */
const BOOLEAN_TOOL_FIELDS: ReadonlySet<string> = new Set(["isolated", "writes"]);

/** Coerce "true"/"false" strings to booleans on the known boolean fields of `record`.
 *  Returns a copy (never mutates the input) and whether anything changed. */
function coerceBooleanFields(record: Record<string, unknown>): { value: Record<string, unknown>; changed: boolean } {
  const value: Record<string, unknown> = { ...record };
  let changed = false;
  for (const [key, raw] of Object.entries(value)) {
    if (BOOLEAN_TOOL_FIELDS.has(key) && (raw === "true" || raw === "false")) {
      value[key] = raw === "true";
      changed = true;
    }
  }
  return { value, changed };
}

function normalizeStepList(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("[")) return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return value;
    }
    if (!Array.isArray(parsed)) return value;
    return parsed.map(asTaskObject);
  }
  if (Array.isArray(value)) {
    const normalized = value.map(asTaskObject);
    return normalized.every((entry, index) => entry === value[index]) ? value : normalized;
  }
  return value;
}

export interface NormalizeResult {
  value: unknown;
  changed: boolean;
}

export function normalizeToolArgs(input: unknown): NormalizeResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { value: input, changed: false };
  }
  const args = input as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...args };
  for (const field of ["tasks", "chain", "skills"] as const) {
    const value = next[field];
    if (field === "skills") {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed.startsWith("[")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      next[field] = parsed;
      changed = true;
      continue;
    }
    const normalized = normalizeStepList(value);
    if (normalized !== value) {
      next[field] = normalized;
      changed = true;
    }
  }
  // Repair string booleans: at call level (`isolated`) and per step (`isolated`,
  // `writes`). Without this, a model that serializes `isolated: "true"` gets a strict
  // validation error instead of the requested isolation.
  const coercedTop = coerceBooleanFields(next);
  if (coercedTop.changed) {
    Object.assign(next, coercedTop.value);
    changed = true;
  }
  for (const field of ["tasks", "chain"] as const) {
    const list = next[field];
    if (!Array.isArray(list)) continue;
    let replaced = false;
    const coercedList = list.map((step) => {
      if (typeof step !== "object" || step === null || Array.isArray(step)) return step;
      const coerced = coerceBooleanFields(step as Record<string, unknown>);
      if (coerced.changed) {
        replaced = true;
        return coerced.value;
      }
      return step;
    });
    if (replaced) {
      next[field] = coercedList;
      changed = true;
    }
  }
  return changed ? { value: next, changed: true } : { value: input, changed: false };
}

export type { BudgetState, SessionCounter };
export { isWriterAgent };
