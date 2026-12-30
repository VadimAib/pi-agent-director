/**
 * director-tool.ts — the `director` tool's execution body, extracted from `index.ts` (Q104/Q111).
 *
 * `index.ts` keeps the registration and the wiring; this module owns the orchestration:
 * plan validation, the background/foreground split, the job lifecycle and the result
 * envelope. It receives the session state it needs as a `DirectorToolRuntime`, so it holds
 * no closure over the extension factory.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  appendFinalEntry,
  createOutputFilePath,
  writeInitialEntry,
  cleanupOutputFile,
} from "./output-file.ts";
import type { AgentConfig } from "./agents.ts";
import {
  DEFAULT_CALL_BUDGET,
  emptyBudget,
  resolveBudget,
  type BudgetScope,
} from "./budget.ts";
import { allJobs, deleteJob, generateJobId, getJob, jobsSize, MAX_JOBS, setJob, settleJob } from "./jobs.ts";
import {
  clearStepWidget,
  deleteActiveJob,
  markStepDoneIfRunning,
  onStepEnd,
  onStepStart,
  PROGRESS_TICK_MS,
  renderProgressText,
  renderStepWidget,
  setActiveJob,
  setSessionLimits,
  setSessionSpent,
  setStepTokens,
  setUIContext,
  startStepTicker,
} from "./live.ts";
import { appendBudget, appendChildUsage, appendJob, appendStepEntry } from "./records.ts";
import { formatResult, type BriefDetails, type BriefOutcome, type BriefStructured } from "./result.ts";
import {
  createClient,
  inheritedModel,
  runChild,
  splitModel,
  type ChildClient,
  type RunOutcome,
} from "./runner.ts";
import { discoverSkills, planSkills } from "./skills.ts";
import {
  executePlan,
  MAX_CONCURRENT,
  MAX_STEPS,
  SYNC_FLAG,
  planDirector,
  type DispatchDeps,
  type ExecutionResult,
  type SessionCounter,
  type DirectorStep,
  type DirectorMode,
  toOutcome,
} from "./tool.ts";
import { buildStepEntry } from "./ui.ts";
import { publishSteer, STEER_CHANNEL, type SteerCommand } from "./steer.ts";
import { evaluateCriterion, parseCriterion } from "./criterion.ts";
import { type ConfinementIntegration, resolveConfinementLevel } from "./confinement.ts";

/** Child clients captured per job so steer commands can cross the process boundary:
   cancel → client.abort(), newTask/switchModel/criterion → client.followUp(). */
export const steerClients = new Map<string, ChildClient>();

/** Steer commands that arrived before the job's client was created; flushed on capture. */
export const pendingSteerCommands = new Map<string, SteerCommand[]>();

/** Lifecycle event names published on `pi.events` for other extensions to subscribe. */
export const DIRECTOR_EVENTS = {
  started: "director:started",
  activity: "director:activity",
  completed: "director:completed",
  failed: "director:failed",
  compacted: "director:compacted",
} as const;

interface DirectorEventStarted {
  jobId: string;
  label: string | undefined;
  agent: string | undefined;
  mode: DirectorMode;
  startedAt: number;
}

interface DirectorEventActivity {
  jobId: string;
  label: string;
  stepIndex: number;
  totalSteps: number;
  tokens: number;
  contextPercent: number | undefined;
}

interface DirectorEventCompleted {
  jobId: string;
  label: string | undefined;
  status: string;
  tokens: number;
  cost: number | undefined;
  durationMs: number;
  contextPercent: number | undefined;
}

interface DirectorEventFailed {
  jobId: string;
  label: string | undefined;
  error: string;
  durationMs: number;
}

interface DirectorEventCompacted {
  jobId: string | undefined;
  tokens: number;
}

/** Self-documenting help block: what `director` is, when to use it, and the correct shape. */
function directorHelpText(): string {
  const lines: string[] = [];
  lines.push("");
  lines.push("director — orchestrate isolated Pi subagent sessions from a parent session.");
  lines.push("");
  lines.push("What it is: one tool ('director') plus 'director-result' for background jobs. It launches");
  lines.push("isolated child agents, each with its own budget, model, and permissions, and collects their");
  lines.push("digests when they finish.");
  lines.push("");
  lines.push("When to use it:");
  lines.push("- 'task' — one child, one job (foreground, blocks the turn).");
  lines.push("- 'tasks' — up to 8 independent children, 4 at a time (background by default).");
  lines.push("- 'chain' — sequential children; each sees the previous step's output.");
  lines.push("- 'steer' / 'cancel' — hand a running background job a new task or stop it.");
  lines.push("");
  lines.push("When NOT to use it: a single, simple task that one agent can complete directly — that adds");
  lines.push("unnecessary orchestration overhead.");
  lines.push("");
  lines.push("Correct shape (array of objects, not a JSON string):");
  lines.push("  { \"tasks\": [ { \"task\": \"Search for sources on tokens vs strings\", \"agent\": \"searcher\" } ] }");
  lines.push("");
  lines.push("Background mode is the default: the call returns a jobId immediately and you are woken with");
  lines.push("the digest — do not poll director-result. Call /director-agents to see available agents.");
  return lines.join("\n");
}

/** Prepend the self-documenting help block to a usage error so the model learns from it. */
function usageError(message: string): string {
  return message + directorHelpText();
}

/** Emit a lifecycle event on the shared event bus. Best-effort: a failed emit must not
 *  break the tool call. */
function emitDirectorEvent(pi: ExtensionAPI, event: string, payload: unknown): void {
  try {
    pi.events.emit(event, payload);
  } catch {
    // Observability must never break execution.
  }
}

/**
 * Run a host call that may touch a stale extension context. A background job can settle
 * after the session was replaced, reloaded, or shut down — at that point every
 * `pi.appendEntry` / `pi.appendUsage` throws "stale context". Losing one durable record is
 * acceptable; an unhandled rejection that crashes the host process is not.
 */
function safeHostCall(action: string, fn: () => void): void {
  try {
    fn();
  } catch {
    // Stale or disposed host context: drop the record, never crash the host.
    void action;
  }
}

/** Deliver a steer command to a running child process. Returns true when the client
 *  was found and the delivery was initiated. */
export function deliverSteer(jobId: string, command: SteerCommand): boolean {
  const client = steerClients.get(jobId);
  if (client === undefined) {
    const pending = pendingSteerCommands.get(jobId) ?? [];
    pending.push(command);
    pendingSteerCommands.set(jobId, pending);
    return false;
  }
  if (command.type === "cancel") {
    void client.abort();
  } else {
    // newTask / switchModel / criterion are injected as a follow-up user message so
    // the child agent receives it mid-run and can act on it.
    void client.followUp(JSON.stringify({ kind: "steer", ...command }));
  }
  return true;
}

/** Flush any pending steer commands for a job once its client is available. */
function flushPendingSteer(jobId: string, client: ChildClient): void {
  const pending = pendingSteerCommands.get(jobId);
  if (pending === undefined || pending.length === 0) return;
  pendingSteerCommands.delete(jobId);
  for (const command of pending) {
    if (command.type === "cancel") {
      void client.abort();
    } else {
      void client.followUp(JSON.stringify({ kind: "steer", ...command }));
    }
  }
}

type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

/** The session state the tool body needs; `index.ts` supplies it from the factory closure. */
export interface DirectorToolRuntime {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  agents: AgentConfig[];
  sessionCounter: SessionCounter;
  sessionLimits: BudgetScope;
  concurrency: number;
  lastUserPrompt: string;
  budgetError: string | undefined;
  scheduleReport: () => void;
  /**
   * True when `prepareArguments` repaired the call (e.g. a JSON-string `tasks` was
   * converted to an array of objects). Used to warn the model that its input changed.
   */
  argsWereNormalized: boolean;
  /** This package's entry, so the child loads the same code. */
  extensionEntry: string;
  /**
   * True when the human has approved a `kernel`-level child this session (via the
   * `--director-allow-kernel` flag or a UI confirmation). Passed to `DispatchDeps.allowKernel`.
   */
  allowKernel: boolean;
  /**
   * Confirm a `kernel`-level child with the human through the UI. Returns true when
   * approved. Undefined in a headless child (no UI) — the caller then falls back to the
   * flag alone. Passed to `DispatchDeps.confirmKernel`.
   */
  confirmKernel?: (step: { label: string; agent: string; confinement?: string }) => Promise<boolean>;
  /**
   * Integration with the pi-confinement Pi extension (optional; undefined when not loaded).
   * Its level is the default layer in the precedence chain
   * `step > call > agent > pi-confinement extension`.
   */
  confinement: ConfinementIntegration | undefined;
}

/** Run a single steer iteration: spawn a child with the given agent/task and return the
 *  outcome. The client is created fresh per iteration so each steer step is isolated. */
async function runSteerIteration(
  deps: DispatchDeps,
  agent: AgentConfig,
  task: string,
  callLimits: BudgetScope,
  sessionLimits: BudgetScope,
  stepIndex: number,
  jobId?: string,
): Promise<RunOutcome> {
  // A steer re-run must keep the agent's isolation contract: an agent with
  // `isolated: true` in its frontmatter stays isolated on steer iterations too.
  // It must also keep the extension-entry contract: from a checkout, children load
  // the checkout copy (`-ne --extension <path>`), not the installed npm package.
  const isolated = agent.isolated ?? false;
  const { client, confinementLevel, isolatedCwd } = await deps.createClient(
    agent,
    deps.cwd,
    undefined,
    deps.extensionEntry,
    undefined,
    false,
    deps.confinementLevel,
    isolated,
    jobId,
  );
  const childCounter = { state: emptyBudget(), reserved: 0 };
  return await deps.runChild({
    agent,
    task,
    cwd: deps.cwd,
    callLimits,
    sessionLimits,
    counter: childCounter,
    ...(confinementLevel === undefined ? {} : { confinementLevel }),
    ...(isolatedCwd === undefined ? {} : { isolatedCwd }),
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(isolated ? { isolated } : {}),
    client,
    skillPointers: deps.skillPointers(agent, undefined),
    onUsage: () => {},
  });
}

export async function executeDirectorTool(
  runtime: DirectorToolRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback | undefined,
): Promise<AgentToolResult<BriefDetails | Record<string, never>>> {
  if (runtime.budgetError !== undefined) {
    return {
      content: [{ type: "text", text: usageError("director: " + runtime.budgetError) }],
      details: {},
      isError: true,
    };
  }
  const planned = planDirector(params);
  if ("error" in planned) {
    return {
      content: [{ type: "text", text: usageError("director: " + planned.error) }],
      details: {},
      isError: true,
    };
  }
  const plan = planned.plan;
  // Reject unknown agents before any dispatch, naming the available set so the model
  // can recover without another turn (Q20=b).
  const dispatchAgents = plan.mode === "steer" || plan.mode === "cancel" ? [] : plan.steps;
  const unknownAgents = [...new Set(dispatchAgents.map((step) => step.agent))].filter(
    (name) => !runtime.agents.some((agent) => agent.name === name),
  );
  if (unknownAgents.length > 0) {
    const available = runtime.agents.map((agent) => `"${agent.name}"`).join(", ");
    // If the task mentions web/search and `searcher` is available but unused, call it out
    // explicitly so the model can recover without another turn.
    const taskText = dispatchAgents.map((step) => step.task).join(" ");
    const looksLikeWebSearch = /search|web|internet|url|http|поиск|веб/i.test(taskText);
    const searcherAvailable = runtime.agents.some((agent) => agent.name === "searcher");
    let searcherHint = "";
    if (looksLikeWebSearch && searcherAvailable) {
      searcherHint = ` For web-search tasks, use the "searcher" agent (it has web_search / web_fetch).`;
    }
    return {
      content: [{ type: "text", text: usageError("director: unknown agent " + unknownAgents.map((name) => '"' + name + '"').join(", ") + "; available agents: " + available + "." + searcherHint) }],
      details: {},
      isError: true,
    };
  }
  // Warn the model if its call arguments were repaired (e.g. a JSON-string `tasks`
  // converted to an array of objects). This is informational: the call proceeds
  // normally, but the model should pass the correct shape next time.
  const normalizationWarning = runtime.argsWereNormalized
    ? `director: your call arguments were repaired — a JSON-string "tasks" or "chain" was converted to an array of objects. Pass an array of objects directly, e.g. [{ "task": "...", "agent": "searcher" }].\n\n`
    : "";
  const skills = discoverSkills(runtime.ctx.cwd, getAgentDir());
  // The widget is drawn into the current session's UI (Q87).
  setUIContext(runtime.ctx);
  setSessionLimits(runtime.sessionLimits);

  // The model a child inherits: the parent's physical model, never a virtual one (Q95).
  const parentModel = inheritedModel(runtime.ctx);

  /**
   * Add the child's spend to the parent's totals (Q85). `appendUsage` is the host's
   * channel for usage the session's own messages do not carry, so the footer and
   * `/session` count the children too. The model is the child's own when the agent
   * sets one, otherwise the parent's.
   */
  function recordChildUsage(outcome: BriefOutcome): void {
    if (outcome.usage === undefined) return;
    const step = plan.steps.find((entry) => entry.label === outcome.label);
    const agent = step === undefined ? undefined : runtime.agents.find((entry) => entry.name === step.agent);
    // The model that actually ran: step > call > agent > parent (Q95). Recording the
    // agent's model here would mislabel a step that overrode it.
    const model =
      step?.model ??
      plan.model ??
      agent?.model ??
      (parentModel === undefined ? undefined : `${parentModel.provider}/${parentModel.model}`);
    if (model === undefined) return;
    const { provider, model: modelId } = splitModel(model);
    appendChildUsage(runtime.pi, outcome.usage, provider, modelId, outcome.label);
  }

  /** Build dispatch deps with a custom onStep callback (no duplication between modes). */
  function makeDeps(
    onStep: (outcome: BriefOutcome) => void,
    onUsage: (label: string, tokens: number, index: number, total: number) => void,
    abort?: AbortSignal,
    jobId?: string,
  ): DispatchDeps {
    return {
      cwd: runtime.ctx.cwd,
      sessionLimits: runtime.sessionLimits,
      sessionCounter: runtime.sessionCounter,
      maxConcurrent: runtime.concurrency,
      ...(abort === undefined ? {} : { signal: abort }),
      resolveAgent: (name) => runtime.agents.find((agent) => agent.name === name),
      skillPointers: (agent, callSkills) =>
        planSkills(skills.skills, agent.skills, callSkills, runtime.lastUserPrompt).pointers,
      noSkills: (agent, callSkills) =>
        planSkills(skills.skills, agent.skills, callSkills, runtime.lastUserPrompt).disabled,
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
          cwd ?? runtime.ctx.cwd,
          parent ?? {
            ...(parentModel === undefined ? {} : { model: parentModel }),
            ...(runtime.ctx.thinkingLevel === undefined ? {} : { thinking: runtime.ctx.thinkingLevel }),
          },
          extensionPath ?? runtime.extensionEntry,
          modelOverride,
          noSkills,
          confinement,
          isolated,
          jobId,
          noContextFiles,
        );
        if (jobId !== undefined) {
          steerClients.set(jobId, result.client);
          flushPendingSteer(jobId, result.client);
        }
        return result;
      },
      runChild,
      onStep,
      onUsage,
      extensionEntry: runtime.extensionEntry,
      allowKernel: runtime.allowKernel,
      ...(runtime.confirmKernel === undefined
        ? {}
        : { confirmKernel: runtime.confirmKernel as (step: { label: string; agent: string; confinement?: string }) => Promise<boolean> }),
      // The pi-confinement extension level is the default layer (Q-confinement): the last
      // in the precedence chain `step > call > agent > pi-confinement extension`.
      // `"unavailable"` (probeError) fails closed in wrapWithSandboxArgv.
      ...(runtime.confinement === undefined
        ? {}
        : { confinementLevel: resolveConfinementLevel(runtime.confinement) }),
      now: () => Date.now(),
      ...(jobId === undefined ? {} : { outputFilePath: jobOutputFile(jobId) }),
      ...(jobId === undefined ? {} : { outputInitialPrompt: jobInitialPrompt(jobId) }),
      ...(jobId === undefined ? {} : { onCompaction: (usage) => emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.compacted, { jobId, tokens: usage.totalTokens }) }),
      // The job id lands in the child's rules file so steer acknowledgements from the
      // child's input hook carry it; `runChild` forwards it to `createClient`.
      ...(jobId === undefined ? {} : { jobId }),
    };
  }

  /** Output file path for a background job, created lazily on first access. */
  const outputFilePaths = new Map<string, string>();
  const outputFileInitialPrompts = new Map<string, string>();
  function jobOutputFile(jobId: string): string {
    let path = outputFilePaths.get(jobId);
    if (path !== undefined) return path;
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const sessionId = runtime.ctx.sessionManager.getSessionId();
    path = createOutputFilePath(runtime.ctx.cwd, jobId, sessionId, uid);
    outputFilePaths.set(jobId, path);
    return path;
  }
  function jobInitialPrompt(jobId: string): string {
    let prompt = outputFileInitialPrompts.get(jobId);
    if (prompt !== undefined) return prompt;
    prompt = plan.steps.map((step) => step.task).join("\n\n");
    outputFileInitialPrompts.set(jobId, prompt);
    return prompt;
  }

  // Background mode is the default: the main session never waits for sub-runtimes.
  // Synchronous execution blocks the parent turn, so it is a human decision (Q105):
  // the schema has no `background` field, and only `--director-sync` turns sync on.
  const syncByDefault = runtime.pi.getFlag(SYNC_FLAG) === "true";
  const background = !syncByDefault;

  // steer / cancel are job-control operations handled by executePlan's jobControl return.
  // The steer command is also published on the shared event bus so a running child
  // (same session or a child extension) can receive it (D6, option b).
  // steer with criterion runs an iterate-until loop: re-run the job's agent with the
  // steer task until the criterion is met or the safety cap is reached.
  if (plan.mode === "steer" || plan.mode === "cancel") {
    const targetJobId = (plan.steer ?? plan.cancel)!.jobId;
    const targetJob = getJob(targetJobId);
    if (targetJob === undefined) {
      return {
        content: [{ type: "text", text: usageError('director: unknown job "' + targetJobId + '"') }],
        details: {},
        isError: true,
        structuredContent: { jobId: targetJobId, status: "unknown" },
      };
    }
    if (targetJob.status !== "running") {
      return {
        content: [
          {
            type: "text",
            text: usageError('director: job "' + targetJobId + '" is not running (' + targetJob.status + ')'),
          },
        ],
        details: {},
        isError: true,
        structuredContent: { jobId: targetJobId, status: targetJob.status },
      };
    }

    if (plan.mode === "steer") {
      const steer = plan.steer;
      if (steer === undefined) {
        return {
          content: [{ type: "text", text: usageError("director: steer mode requires a steer payload") }],
          details: {},
          isError: true,
        };
      }
      const agent = targetJob.agent !== undefined ? runtime.agents.find((a) => a.name === targetJob.agent) : undefined;
      if (agent === undefined) {
        return {
          content: [{ type: "text", text: usageError('director: cannot resolve agent "' + (targetJob.agent ?? "(none)") + '" for steer iteration') }],
          details: {},
          isError: true,
        };
      }

      // Iterate-until-criterion loop. Each iteration runs a fresh child with the steer
      // task; after each run the criterion is evaluated against the outcome.
      const maxSteps = 10; // safety cap so a miswritten criterion cannot loop forever
      const callLimits = resolveBudget(DEFAULT_CALL_BUDGET, {}, {});
      const deps = makeDeps(
        () => {},
        () => {},
        signal,
        targetJobId,
      );
      let stepIndex = 0;
      let stopped = false;
      const stepOutcomes: BriefOutcome[] = [];

      while (stepIndex < maxSteps && !stopped) {
        stepIndex += 1;
        const run = await runSteerIteration(deps, agent, steer.task, callLimits, runtime.sessionLimits, stepIndex, targetJobId);
        stepOutcomes.push(
          toOutcome(
            { agent: agent.name, task: steer.task, label: `steer-${stepIndex}` },
            run,
            callLimits.maxTokens,
            undefined,
            "session",
          ),
        );
        if (steer.criterion !== undefined) {
          const parsed = parseCriterion(steer.criterion);
          if (!("error" in parsed)) {
            stopped = evaluateCriterion(parsed.criterion, {
              status: run.status,
              tokens: run.tokens,
              cost: run.cost,
              contextPercent: run.contextPercent,
              stepIndex,
              maxSteps,
            });
          }
        } else {
          stopped = true;
        }
        if (deps.signal?.aborted === true) break;
      }

      const command: SteerCommand = {
        type: "newTask",
        jobId: targetJobId,
        task: steer.task,
        ...(steer.criterion !== undefined ? { criterion: steer.criterion } : {}),
      };
      publishSteer(runtime.pi.events, command);
      // Deliver cross-process: cancel aborts the child, newTask injects a follow-up message.
      deliverSteer(targetJobId, command);

      // Persist steer intent with the job.
      const job = getJob(targetJobId);
      if (job) {
        job.criterion = steer.criterion ?? job.criterion;
        job.steerTask = steer.task;
        setJob(targetJobId, job);
      }

      // Settle the job with the iteration outcomes.
      const endedAt = Date.now();
      const lastOutcome = stepOutcomes[stepOutcomes.length - 1];
      const lastStructured = lastOutcome === undefined ? undefined : formatResult(lastOutcome).structuredContent;
      settleJob(targetJobId, {
        status: "completed",
        result: lastStructured === undefined ? undefined : { ...lastStructured, text: lastOutcome?.text },
        steps: stepOutcomes,
        content: stepOutcomes.map((o) => formatResult(o).content).join("\n\n"),
        startedAt: targetJob.startedAt ?? endedAt,
        endedAt,
        durationMs: endedAt - (targetJob.startedAt ?? endedAt),
      });
      steerClients.delete(targetJobId);
      pendingSteerCommands.delete(targetJobId);
      deleteActiveJob(targetJobId);
      appendJob(runtime.pi, {
        jobId: targetJobId,
        status: "completed",
        label: lastOutcome?.label,
        tokens: lastOutcome?.tokens,
        durationMs: endedAt - (targetJob.startedAt ?? endedAt),
        at: endedAt,
      });
      emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.completed, {
        jobId: targetJobId,
        label: lastOutcome?.label,
        status: "completed",
        tokens: lastOutcome?.tokens ?? 0,
        cost: lastOutcome?.cost,
        durationMs: endedAt - (targetJob.startedAt ?? endedAt),
        contextPercent: lastOutcome?.contextPercent,
      });
      runtime.scheduleReport();

      return {
        content: [{ type: "text", text: `director: steer ${targetJobId} — ${stepIndex} iteration(s) ran` }],
        details: {},
        structuredContent: { jobId: targetJobId, status: "accepted" },
      };
    }

    // cancel
    const command: SteerCommand = { type: "cancel", jobId: targetJobId };
    publishSteer(runtime.pi.events, command);
    deliverSteer(targetJobId, command);
    const job = getJob(targetJobId);
    if (job) {
      job.controller?.abort();
      job.status = "cancelled";
      delete job.controller;
      setJob(targetJobId, job);
    }
    return {
      content: [{ type: "text", text: `director: cancel ${targetJobId}` }],
      details: {},
      structuredContent: { jobId: targetJobId, status: "accepted" },
    };
  }

  if (background) {
    const jobId = generateJobId();
    const jobSteps: BriefOutcome[] = [];
    if (jobsSize() >= MAX_JOBS) {
      // Never evict a running job: its controller is still live and aborting it
      // would orphan the child. Skip running jobs and, if every job is running,
      // refuse the new job instead of evicting.
      const oldest = allJobs().find(([, job]) => job.status !== "running");
      if (oldest === undefined) {
        return {
          content: [{ type: "text", text: usageError("director: job queue at capacity (" + MAX_JOBS + "); refusing new job") }],
          details: {},
          isError: true,
        };
      }
      deleteJob(oldest[0]);
    }
    const controller = new AbortController();
    // The job's clock starts here, so its report can name the duration (Q107).
    const startedAt = Date.now();
    const pendingSteps = plan.mode === "single" ? [plan.steps[0]!] : plan.steps;
    setJob(jobId, {
      status: "running",
      steps: jobSteps,
      controller,
      labels: pendingSteps.map((step) => step.label),
      agent: pendingSteps[0]?.agent,
      startedAt,
    });
    appendJob(runtime.pi, { jobId, status: "running", at: Date.now() });
    emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.started, {
      jobId,
      label: pendingSteps[0]?.label,
      agent: pendingSteps[0]?.agent,
      mode: plan.mode,
      startedAt,
    });

    // Write the initial prompt to the JSONL output file.
    writeInitialEntry(jobOutputFile(jobId), jobId, jobInitialPrompt(jobId), runtime.ctx.cwd);

    // Mark all pending steps as running before execution starts.
    setSessionSpent(runtime.sessionCounter.state.tokens);
    for (const step of pendingSteps) {
      onStepStart(step.label, step.agent);
    }
    renderStepWidget();
    startStepTicker();
    setActiveJob(jobId, { label: plan.steps[0]?.label, startedAt: Date.now(), status: "running" });

    const bgDeps = makeDeps(
      (outcome) => {
        jobSteps.push(outcome);
        const job = getJob(jobId);
        if (job) job.steps = jobSteps;
        onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
        // The fold already happened inside `executePlan`; seed the footer from it.
        setSessionSpent(runtime.sessionCounter.state.tokens);
        renderStepWidget();
        safeHostCall("recordChildUsage", () => recordChildUsage(outcome));
        safeHostCall("appendStepEntry", () =>
          appendStepEntry(runtime.pi, buildStepEntry(outcome)),
        );
        const index = jobSteps.length - 1;
        emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.activity, {
          jobId,
          label: outcome.label,
          stepIndex: index,
          totalSteps: plan.steps.length,
          tokens: outcome.tokens,
          contextPercent: outcome.contextPercent,
        });
      },
      (label, tokens, index, total) => {
        // Live tokens for a running step: redraw the widget so the count moves in
        // real time instead of only at the end (Q63).
        setStepTokens(label, tokens);
      },
      controller.signal,
      jobId,
    );

    void (async () => {
      const labels = pendingSteps.map((step) => step.label);
      try {
        const result = await executePlan(plan, bgDeps);
        clearStepWidget(labels);
        if (result.refused !== undefined) {
          const endedAt = Date.now();
          if (!settleJob(jobId, { status: "failed", error: result.refused, steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
          steerClients.delete(jobId);
          pendingSteerCommands.delete(jobId);
          deleteActiveJob(jobId);
          safeHostCall("appendFinalEntry", () =>
            appendFinalEntry(jobOutputFile(jobId), {
              status: "failed",
              error: result.refused,
              durationMs: endedAt - startedAt,
            }),
          );
          cleanupOutputFile(jobOutputFile(jobId));
          outputFilePaths.delete(jobId);
          outputFileInitialPrompts.delete(jobId);
          safeHostCall("appendJob", () =>
            appendJob(runtime.pi, { jobId, status: "failed", error: result.refused, durationMs: endedAt - startedAt, at: endedAt }),
          );
          safeHostCall("emit failed", () =>
            emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.failed, {
              jobId,
              label: pendingSteps[0]?.label,
              error: result.refused,
              durationMs: endedAt - startedAt,
            }),
          );
          safeHostCall("scheduleReport", () => runtime.scheduleReport());
          return;
        }
        const blocks: string[] = [];
        const structured: BriefStructured[] = [];
        for (const outcome of result.outcomes) {
          const formatted = formatResult(outcome);
          blocks.push(formatted.content);
          structured.push(formatted.structuredContent);
        }
        const lastStructured = structured[structured.length - 1]!;
        const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
        const finalStructured: BriefStructured =
          plan.mode === "single" ? lastStructured : { ...lastStructured, steps: structured };
        const details: BriefDetails = { ...finalStructured, text: lastOutcome.text };
        const endedAt = Date.now();
        if (
          !settleJob(jobId, {
            status: "completed",
            result: details,
            steps: jobSteps,
            content: blocks.join("\n\n"),
            confinementLevel: lastOutcome.confinementLevel,
            startedAt,
            endedAt,
            durationMs: endedAt - startedAt,
          })
        ) return;
        steerClients.delete(jobId);
        pendingSteerCommands.delete(jobId);
        deleteActiveJob(jobId);
        safeHostCall("appendJob", () =>
          appendJob(runtime.pi, {
            jobId,
            status: "completed",
            label: lastOutcome.label,
            tokens: lastOutcome.tokens,
            ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
            durationMs: endedAt - startedAt,
            ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
            ...(lastOutcome.confinementLevel === undefined ? {} : { confinementLevel: lastOutcome.confinementLevel }),
            at: endedAt,
          }),
        );
        // The digest reaches the session on its own; the model never has to poll (Q108).
        safeHostCall("scheduleReport", () => runtime.scheduleReport());
        safeHostCall("emit completed", () =>
          emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.completed, {
            jobId,
            label: lastOutcome.label,
            status: "completed",
            tokens: lastOutcome.tokens,
            cost: lastOutcome.cost,
            durationMs: endedAt - startedAt,
            contextPercent: lastOutcome.contextPercent,
          }),
        );
        safeHostCall("appendFinalEntry", () =>
          appendFinalEntry(jobOutputFile(jobId), {
            status: "completed",
            tokens: lastOutcome.tokens,
            ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
            durationMs: endedAt - startedAt,
            ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
            ...(lastOutcome.confinementLevel === undefined ? {} : { confinementLevel: lastOutcome.confinementLevel }),
            result: details,
          }),
        );
        cleanupOutputFile(jobOutputFile(jobId));
        outputFilePaths.delete(jobId);
        outputFileInitialPrompts.delete(jobId);
      } catch (error) {
        clearStepWidget(labels);
        const endedAt = Date.now();
        if (!settleJob(jobId, { status: "failed", error: String(error), steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
        steerClients.delete(jobId);
        pendingSteerCommands.delete(jobId);
        deleteActiveJob(jobId);
        safeHostCall("appendFinalEntry", () =>
          appendFinalEntry(jobOutputFile(jobId), {
            status: "failed",
            error: String(error),
            durationMs: endedAt - startedAt,
          }),
        );
        cleanupOutputFile(jobOutputFile(jobId));
        outputFilePaths.delete(jobId);
        outputFileInitialPrompts.delete(jobId);
        safeHostCall("appendJob", () =>
          appendJob(runtime.pi, { jobId, status: "failed", error: String(error), durationMs: endedAt - startedAt, at: endedAt }),
        );
        safeHostCall("emit failed", () =>
          emitDirectorEvent(runtime.pi, DIRECTOR_EVENTS.failed, {
            jobId,
            label: pendingSteps[0]?.label,
            error: String(error),
            durationMs: endedAt - startedAt,
          }),
        );
        safeHostCall("scheduleReport", () => runtime.scheduleReport());
      } finally {
        // Persist the cumulative session spend even when the job failed or was refused.
        // Best-effort only: a stale extension context (session replacement / reload) must
        // never turn a background job's budget record into an unhandled rejection that
        // crashes the host process.
        try {
          appendBudget(runtime.pi, runtime.sessionCounter.state);
        } catch {
          // digest already reached the session; nothing to report here
        }
      }
    })();

    return {
      content: [
        {
          type: "text",
          text: `${normalizationWarning}director: job ${jobId} started (background). STOP — do not poll director-result, do not check on the children, do not start new work. End your turn now and wait for the wake-up message with the digest.`,
        },
      ],
      details: {},
      structuredContent: { jobId, status: "accepted", endTurn: true },
    };
  }

  const completed: BriefOutcome[] = [];
  // Mark all pending steps as running before execution starts.
  const pendingSteps = plan.mode === "single" ? [plan.steps[0]!] : plan.steps;
  setSessionSpent(runtime.sessionCounter.state.tokens);
  for (const step of pendingSteps) {
    onStepStart(step.label, step.agent);
  }
  renderStepWidget();
  startStepTicker();
  const deps = makeDeps(
    (outcome) => {
      completed.push(outcome);
      onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
      // The fold already happened inside `executePlan`; seed the footer from it.
      setSessionSpent(runtime.sessionCounter.state.tokens);
      renderStepWidget();
      recordChildUsage(outcome);
      // The display block is appended for every finished step, whether or not the host
      // gave us `onUpdate`: it is the only per-child view of a `tasks[]` call (Q80).
      appendStepEntry(runtime.pi, buildStepEntry(outcome));
      if (onUpdate === undefined) return;
      const blocks = completed.map((entry) => formatResult(entry).content);
      const latest = completed[completed.length - 1]!;
      const formatted = formatResult(latest);
      try {
        onUpdate({
          content: [{ type: "text", text: blocks.join("\n\n") }],
          details: { ...formatted.structuredContent, text: latest.text },
          structuredContent: formatted.structuredContent as unknown as StructuredContent,
        });
      } catch {
        // Progress is observability; a rendering failure must not lose the step's result.
      }
    },
    (label, tokens, index, total) => {
      // Live tokens for a running step: redraw the widget so the count moves in
      // real time instead of only at the end (Q63).
      setStepTokens(label, tokens);
      if (onUpdate !== undefined) {
        try {
          onUpdate({
            content: [{ type: "text", text: renderProgressText() }],
            details: {},
          });
        } catch {
          // Progress is observability; a rendering failure must not block execution.
        }
      }
    },
    signal,
  );

  // Live progress ticker: updates the host while steps run.
  let progressTicker: ReturnType<typeof setInterval> | undefined;
  if (onUpdate !== undefined) {
    progressTicker = setInterval(() => {
      try {
        onUpdate({
          content: [{ type: "text", text: renderProgressText() }],
          details: {},
        });
      } catch {
        // Progress is observability; a rendering failure must not block execution.
      }
    }, PROGRESS_TICK_MS);
  }

  const stepLabels = pendingSteps.map((step) => step.label);
  let result: ExecutionResult;
  try {
    result = await executePlan(plan, deps);
  } finally {
    if (progressTicker !== undefined) clearInterval(progressTicker);
    clearStepWidget(stepLabels);
    // Persist the cumulative session spend even when the call was refused or threw.
    appendBudget(runtime.pi, runtime.sessionCounter.state);
  }

  if (result.refused !== undefined) {
    return {
      content: [{ type: "text", text: usageError("director: " + result.refused) }],
      details: {},
      isError: true,
    };
  }

  const blocks: string[] = [];
  const structured: BriefStructured[] = [];
  for (const outcome of result.outcomes) {
    const formatted = formatResult(outcome);
    blocks.push(formatted.content);
    structured.push(formatted.structuredContent);
  }
  // Mark any steps still running as done (refusal or early return).
  for (const step of plan.steps) {
    const outcome = result.outcomes.find((o) => o.label === step.label);
    markStepDoneIfRunning(step.label, outcome?.tokens, outcome?.contextPercent);
  }

  const lastStructured = structured[structured.length - 1]!;
  const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
  const finalStructured: BriefStructured =
    plan.mode === "single" ? lastStructured : { ...lastStructured, steps: structured };
  const details: BriefDetails = { ...finalStructured, text: lastOutcome.text };

  return {
    content: [{ type: "text", text: `${normalizationWarning}${blocks.join("\n\n")}` }],
    details,
    structuredContent: finalStructured as unknown as StructuredContent,
  };
}
