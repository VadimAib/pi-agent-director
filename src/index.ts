/**
 * index.ts — wiring and lifecycle only. No logic of its own: every decision lives in a
 * module that can be tested without a host, and this file only connects them.
 *
 * This is the internal wiring hub. The package entry is `../index.ts`, which re-exports
 * this factory; `package.json` -> `pi.extensions` points there, never here.
 *
 * It plays two roles, because the same extension is loaded in the parent and in the child:
 *
 *   Parent — registers the `director` tool and `director-result` tool, owns the session
 *            budget and the mention cache, and hands the permission rules to each child.
 *   Child  — when `PI_AGENT_DIRECTOR_RULES` is set, reads the rules at `session_start` and
 *            enforces them in the `tool_call` hook.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import { discoverAgents, loadShippedAgents, type AgentConfig } from "./agents.ts";
import { executeDirectorTool } from "./director-tool.ts";
import { executeDirectorResultTool } from "./director-result-tool.ts";
import {
  MAX_COST_FLAG,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  emptyBudget,
  formatCost,
  type BudgetScope,
} from "./budget.ts";
import { enforceToolCall, type PermissionRule } from "./permissions.ts";
import { readJobRecords, restoreBudget, appendJob, type CustomEntryLike } from "./records.ts";
import { directorToolOutputSchema, type BriefOutcome } from "./result.ts";
import { cleanupStaleTempDirs, RULES_ENV, readRulesFile, inheritedModel, splitModel, type RulesFile } from "./runner.ts";
import { parseSteerPayload, publishSteer, publishSteerAck, subscribeSteer, STEER_CHANNEL, type SteerCommand } from "./steer.ts";
import { directorResultParameters, directorParameters } from "./schema.ts";
import { createMentionCache, discoverSkills } from "./skills.ts";
import {
  MAX_CONCURRENT_FLAG,
  MAX_CONCURRENT,
  MAX_STEPS,
  SYNC_FLAG,
  ALLOW_KERNEL_FLAG,
  normalizeToolArgs,
  type ConfinementLevel,
  type SessionCounter,
} from "./tool.ts";
import { createConfinementIntegration, type ConfinementIntegration } from "./confinement.ts";
import type { BriefDetails } from "./result.ts";
import { agentsListing, agentListSuffix, buildCatalog, renderCall, renderResult, renderStepEntry, type StepEntry } from "./ui.ts";
import { type DirectorJob, getRunningJobs, restoreJobs, setJob } from "./jobs.ts";
import { createWake } from "./wake.ts";
import { setUIContext, deleteActiveJob, clearStepWidget, setSessionLimits } from "./live.ts";
import { createSubagentsAPI, publishSubagentsAPI, publishSubagentsAPIVersioned, SUBAGENTS_API_KEY, type SubagentsAPI, type SubagentsRuntime } from "./subagents-api.ts";
import { steerClients, pendingSteerCommands } from "./director-tool.ts";
import { loadSettings, type DirectorSettings, DEFAULT_SETTINGS } from "./settings.ts";

/** Read a numeric flag, ignoring anything that is not a positive number. */
function numericFlag(pi: ExtensionAPI, name: string): number | undefined {
  const raw = pi.getFlag(name);
  const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Read `directorAllowKernel` from persistent settings (personal + project). Missing file
 *  or bad JSON is not an error: the flag alone still governs. Returns `true` only when the
 *  setting is explicitly `true`. */
function readSettingsAllowKernel(): boolean {
  try {
    return loadSettings(process.cwd()).directorAllowKernel === true;
  } catch {
    return false;
  }
}

/** This package's entry point, resolved from this module, so the child loads the same code. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

export default function directorExtension(pi: ExtensionAPI): void {
  // Best-effort: remove stale temp dirs left by crashed/killed children. Runs on every
  // extension load (parent and child); cheap, idempotent, and never blocks the host.
  cleanupStaleTempDirs();
  const mentionCache = createMentionCache();
  let agents: AgentConfig[] = [];
  // The agents shipped with this package are known at load time; user-added agents
  // (project/global) appear at session_start and are listed by /director-agents and the catalog.
  const shippedAgents = loadShippedAgents();
  const agentDescriptionSuffix = agentListSuffix(shippedAgents);
  /** Skills discovered at `session_start`, so the catalog lists them without per-turn I/O. */
  let sessionSkills: Skill[] = [];
  /** The published SubagentsAPI, created on session_start when skills and parent model are known. */
  let subagentsAPI: SubagentsAPI | undefined;
  /**
   * True in a child process: the parent spawns it with the rules env var set (Q43). A child
   * does not delegate, so it gets no agent catalog — that would only spend tokens per child
   * and tempt nested delegation.
   */
  let childRole = false;
  let sessionRules: PermissionRule[] = [];
  let rulesError: string | undefined;
  let lastUserPrompt = "";
  /**
   * The session budget accumulator: one object for the whole parent session, restored from
   * the branch on `session_start` and shared by foreground calls and background jobs, so a
   * second call cannot reset the ceiling (Q32/Q37/Q65).
   */
  const sessionCounter: SessionCounter = { state: emptyBudget(), reserved: 0 };
  /** Set when the durable budget record is corrupt; the safe answer is to refuse. */
  let budgetError: string | undefined;
  /** True while the main session runs a turn; a wake-up waits for it to settle (Q108). */
  let busy = false;
  /** After an abort the user asked for quiet: later digests land in context without a turn. */
  let quiet = false;
  /** Open extension dialogs; a wake-up waits for them so no turn starts behind a screen. */
  let uiPrompts = 0;
  let promptOpenedWhileBusy = false;
  /** Steer commands awaiting delivery to a running child (keyed by jobId). */
  const pendingSteer = new Map<string, SteerCommand>();
  /**
   * True when the human has approved a `kernel`-level child this session (via the
   * `--director-allow-kernel` flag, the `directorAllowKernel` setting, or a UI confirmation
   * dialog). Set once and kept for the session so a second `kernel` request does not ask
   * again.
   */
  let kernelApproved = false;
  /** Persistent settings loaded from personal + project layers; project overrides global. */
  let sessionSettings: DirectorSettings = { ...DEFAULT_SETTINGS };

  /**
   * Integration with the pi-confinement Pi extension. Detects whether pi-confinement
   * is loaded (its `confinement_status` tool is registered) and subscribes to its
   * confinement-state events on the host's shared event bus. The level is handed to
   * every child run so the sandbox level in digests and wake messages matches what
   * the user sees in the pi-confinement status line. Fail closed: `unavailable`
   * refuses to spawn an unsandboxed child.
   */
  const confinement = createConfinementIntegration(pi);

  const sessionLimits = (): BudgetScope => {
    // No ceiling by default (Q84): a run is bounded by what the caller sets, by the model's
    // context window, and by the caller's abort.
    const maxTokens = numericFlag(pi, MAX_TOKENS_FLAG) ?? UNLIMITED;
    const maxCostUsd = numericFlag(pi, MAX_COST_FLAG);
    return {
      maxTokens,
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
      ...(sessionSettings.defaultMaxTurns > 0 ? { maxTurns: sessionSettings.defaultMaxTurns } : {}),
      ...(sessionSettings.graceTurns > 0 ? { graceTurns: sessionSettings.graceTurns } : {}),
    };
  };
  setSessionLimits(sessionLimits());

  pi.registerFlag(MAX_TOKENS_FLAG, {
    description: "Per-session token ceiling for director (default unlimited)",
    type: "string",
  });
  pi.registerFlag(MAX_COST_FLAG, {
    description: "Per-session USD ceiling for director, enforced only when the provider reports cost",
    type: "string",
  });
  pi.registerFlag(MAX_CONCURRENT_FLAG, {
    description: "Maximum concurrent director children (default 4, ceiling 8)",
    type: "string",
  });
  pi.registerFlag(SYNC_FLAG, {
    description:
      "Run director calls synchronously: the main session waits for every child. Off by default; the model cannot request it (Q105)",
    type: "string",
  });
  pi.registerFlag(ALLOW_KERNEL_FLAG, {
    description:
      "Allow children to run at the kernel confinement level (Seatbelt / bubblewrap / Windows restricted token). Off by default; without it a kernel request is refused or asks for confirmation.",
    type: "string",
  });

  /** Concurrency limit for `tasks[]`, from the flag, clamped to the step ceiling.
   *  Falls back to the persistent `maxConcurrent` setting when the flag is absent. */
  const concurrency = (): number => {
    const value = numericFlag(pi, MAX_CONCURRENT_FLAG);
    const defaultValue = sessionSettings.maxConcurrent ?? MAX_CONCURRENT;
    return value === undefined ? Math.min(defaultValue, MAX_STEPS) : Math.min(value, MAX_STEPS);
  };

  /**
   * Deliver every finished job's digest to the session (Q108). The debounce, the busy/dialog
   * gates and the quiet-after-abort rule live in `wake.ts`; this file only forwards the
   * events that change those gates.
   */
  const wake = createWake(pi, {
    busy: () => busy,
    quiet: () => quiet,
    uiPrompts: () => uiPrompts,
  });

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    // The parent spawns a child with the rules env var set (Q43); only the parent delegates.
    childRole = process.env[RULES_ENV] !== undefined;
    agents = discoverAgents(ctx.cwd, getAgentDir()).agents;
    // Discover skills once per session: the catalog names them so the model never has to
    // read a skill file to learn what exists (Q75).
    sessionSkills = discoverSkills(ctx.cwd, getAgentDir()).skills;
    // The widget belongs to the previous session; clear it and its ticker (Q87).
    setUIContext(ctx);
    setSessionLimits(sessionLimits());
    clearStepWidget();

    // Child role: read the rules file the parent left behind (Q43), and remember the
    // job/criterion paths named there for the steer protocol. Cross-process steer
    // commands arrive through the `input` hook as follow-up messages the parent's
    // `deliverSteer` delivered via `client.followUp()` — the message lands in the
    // child's input queue, not on its in-memory event bus, so `parseSteerPayload`
    // recognises the `{ kind: "steer" }` envelope and re-queues it for the same
    // in-process bus the child is subscribed to. This makes one code path serve both
    // channels: in-process steer (embedded session) and cross-process steer (spawned
    // child) converge on `subscribeSteer`, which flushes the queue from
    // `before_agent_start`.
    const handoff = readRulesFile(process.env[RULES_ENV]);
    let childCriterionPath: string | undefined;
    let steerQueue: SteerCommand[] = [];
    let steerFloodWarned = false;
    const drainSteerQueue = (): void => {
      while (steerQueue.length > 0) {
        const command = steerQueue.shift()!;
        switch (command.type) {
          case "newTask":
            pi.sendUserMessage(command.task, { deliverAs: "followUp" });
            break;
          case "switchModel": {
            const { provider, model } = splitModel(command.model);
            void pi.setModel({ provider, id: model } as unknown as Model<never>).then(
              (ok) => publishSteerAck(pi.events, command.jobId, ok, ok ? undefined : `model ${command.model} not available`),
              (error: unknown) => publishSteerAck(pi.events, command.jobId, false, error instanceof Error ? error.message : String(error)),
            );
            break;
          }
          case "cancel":
            ctx.abort();
            break;
          case "criterion": {
            // Remember the iterate-until expression and persist it so the parent can
            // read it back after the run (cross-process: in-memory state cannot survive
            // a spawn boundary). The parent's own criterion loop in director-tool.ts
            // remains the source of truth; this file is observability.
            if (childCriterionPath !== undefined) {
              try {
                writeFileSync(childCriterionPath, JSON.stringify({ jobId: command.jobId, expr: command.expr }), "utf-8");
              } catch {
                // A missing writable path must not block the steer.
              }
            }
            break;
          }
        }
        if (steerQueue.length > 20 && !steerFloodWarned) {
          steerFloodWarned = true;
        }
      }
    };
    if (handoff !== undefined) {
      if ("error" in handoff) {
        rulesError = handoff.error;
        sessionRules = [];
      } else {
        rulesError = undefined;
        sessionRules = handoff.file.rules;
        childCriterionPath = handoff.file.criterionPath;
      }
    }
    if (childRole) {
      const unsubscribe = subscribeSteer(pi.events, (command) => {
        steerQueue.push(command);
        drainSteerQueue();
        publishSteerAck(pi.events, command.jobId, true);
      });
      // Cross-process steer channel: the parent's `deliverSteer` sends commands to a
      // spawned child via `client.followUp()`. The message lands in this hook, not on
      // the in-memory bus; parse it and feed it back into the same queue.
      pi.on("input", (event) => {
        if (childRole) {
          const payload = parseSteerPayload(event.text);
          if (payload !== undefined) {
            const command: SteerCommand =
              payload.type === "newTask"
                ? { type: "newTask", jobId: payload.jobId, task: payload.task }
                : payload.type === "switchModel"
                  ? { type: "switchModel", jobId: payload.jobId, model: payload.model }
                  : payload.type === "criterion"
                    ? { type: "criterion", jobId: payload.jobId, expr: payload.expr, ...(payload.criterion === undefined ? {} : { criterion: payload.criterion }) }
                    : { type: "cancel", jobId: payload.jobId };
            publishSteer(pi.events, command);
            // Reply on the same channel so the parent can acknowledge in-memory
            // (cross-process the ack is fire-and-forget; the file-based criterion
            // persistence is the authoritative path).
            pi.events.emit(STEER_CHANNEL, {
              kind: "steer_ack",
              jobId: command.jobId,
              type: command.type,
              ok: true,
              channel: "followUp",
            });
            // Consume the message so the steer envelope is not passed to the model
            // as a user prompt; the queue's drain already acted on it.
            return { action: "handled" };
          }
        }
        return undefined;
      });
      pi.on("session_shutdown", () => {
        unsubscribe();
      });
    }

    // Parent role: load persistent settings (personal + project, project overrides global).
    if (!childRole) {
      sessionSettings = loadSettings(ctx.cwd);
    }

    // Parent role: recover the session budget from the branch, never from message sums.
    // A corrupt record means the spend is unknown; refusing is the only safe answer.
    const restored = restoreBudget(ctx.sessionManager.getBranch() as unknown as readonly CustomEntryLike[]);
    if ("error" in restored) {
      budgetError = restored.error;
    } else {
      budgetError = undefined;
      sessionCounter.state = restored.state;
      sessionCounter.reserved = 0;
    }

    // Parent role: recover background jobs from the branch (Q72). A job recorded as
    // `running` was cut off by the restart and is reported as `interrupted`.
    restoreJobs(readJobRecords(ctx.sessionManager.getBranch() as unknown as readonly CustomEntryLike[]));

    // Parent role: publish the SubagentsAPI on globalThis for cross-extension access.
    // Published once per session after skills and parent model are known.
    if (!childRole) {
      const parentModel = inheritedModel(ctx);
      subagentsAPI = createSubagentsAPI({
        pi,
        ctx,
        agents,
        sessionCounter,
        sessionLimits: sessionLimits(),
        concurrency: concurrency(),
        extensionEntry: EXTENSION_ENTRY,
        allowKernel: pi.getFlag(ALLOW_KERNEL_FLAG) === "true" || readSettingsAllowKernel(),
        lastUserPrompt,
        skills: sessionSkills,
        parentModel,
        scheduleReport: wake.schedule,
      });
      publishSubagentsAPIVersioned(subagentsAPI);
    }
  });

  // Wake-up lifecycle (Q108). A background job outlives the turn that started it, so its
  // digest is pushed into the session when it finishes instead of being polled for.
  pi.on("agent_start", async () => {
    busy = true;
    // A new run is the user asking for activity again, so an earlier abort no longer silences wakes.
    quiet = false;
    // A dialog opened during the previous run cannot outlive it, so a lost ui_prompt_end
    // must not block wakes forever.
    if (uiPrompts > 0 && promptOpenedWhileBusy) {
      uiPrompts = 0;
      promptOpenedWhileBusy = false;
    }
  });

  pi.on("ui_prompt_start", async () => {
    if (uiPrompts === 0) promptOpenedWhileBusy = busy;
    uiPrompts += 1;
  });

  pi.on("ui_prompt_end", async () => {
    uiPrompts = Math.max(0, uiPrompts - 1);
    if (uiPrompts === 0) promptOpenedWhileBusy = false;
    // The digest waited for the screen to close; deliver it now rather than at the next settle.
    if (uiPrompts === 0 && !busy) wake.flush();
  });

  pi.on("agent_settled", async (event) => {
    busy = false;
    // After an abort the user asked for quiet: later digests land in the context without a turn.
    quiet = (event as { aborted?: boolean }).aborted === true;
    // A dialog that is still open owns the screen; its ui_prompt_end delivers the digest.
    if (uiPrompts === 0) wake.flush();
  });

  pi.on("before_agent_start", async (event) => {
    // Only a user message can name a manual skill; a custom message carries no prompt text.
    if ((event as { messageType?: string }).messageType === "user") {
      lastUserPrompt = (event as { prompt?: string }).prompt ?? "";
      mentionCache.setPrompt(lastUserPrompt);
    }
    // Tell the model which subagents it can launch (Q75). The section lists the agents and
    // every armable skill by name and short description, and states the rule: arm by name,
    // do not read the skill file here — the child reads it. A child process gets no catalog
    // (it does not delegate), so the section costs tokens only in the parent.
    if (!childRole) {
      const catalog = buildCatalog(agents, sessionSkills);
      if (catalog !== "") {
        const opts = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions;
        if (opts !== undefined) {
          if (opts.sections === undefined) opts.sections = {};
          opts.sections["director_catalog"] = catalog;
        }
      }
    }
  });

  // Child role: the fine level of enforcement (Q17).
  pi.on("tool_call", async (event) =>
    enforceToolCall(sessionRules, rulesError, event, process.cwd()),
  );

  // Release on teardown (quit, reload, session replacement). Best-effort: a failed dispose
  // must not block shutdown.
  pi.on("session_shutdown", async () => {
    // Unpublish the SubagentsAPI so other extensions cannot call into a dead session.
    if (subagentsAPI !== undefined) {
      delete (globalThis as Record<symbol, SubagentsAPI | undefined>)[SUBAGENTS_API_KEY];
      subagentsAPI = undefined;
    }
    // Release the pi-confinement event-bus subscription on teardown. Best-effort: a
    // failed dispose must not block shutdown.
    try {
      confinement.dispose();
    } catch {
      // Teardown must complete regardless.
    }
    // Abort all running jobs so no child outlives the session.
    for (const [jobId, job] of getRunningJobs()) {
      job.controller?.abort();
      job.status = "cancelled";
      delete job.controller;
      setJob(jobId, job);
      deleteActiveJob(jobId);
      appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
    }
    steerClients.clear();
    pendingSteerCommands.clear();
  });

  pi.registerCommand("director-cancel", {
    description: "Cancel a running background director job",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("director: /director-cancel needs an interactive UI", "warning");
        return;
      }
      const running = getRunningJobs();
      if (running.length === 0) {
        ctx.ui.notify("director: no background jobs are running", "info");
        return;
      }

      const label = ([jobId, job]: [string, DirectorJob]): string =>
        `${jobId} (${job.label ?? "unnamed"})`;
      const choice = await ctx.ui.select("Cancel a background job", [
        ...running.map(label),
        "cancel all",
      ]);
      if (choice === undefined) return;

      const targets = choice === "cancel all" ? running : running.filter((entry) => label(entry) === choice);
      for (const [jobId, job] of targets) {
        job.controller?.abort();
        job.status = "cancelled";
        delete job.controller;
        deleteActiveJob(jobId);
        clearStepWidget(job.labels);
        appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
      }
      ctx.ui.notify(`director: cancelled ${targets.length} job(s)`, "info");
    },
  });

  /** List all available agents with their tools and description. Mirrors brief's `/agents`
   *  so the parent model can always see what subagents exist without re-reading the
   *  tool description or the system-prompt catalog section. */
  pi.registerCommand("director-agents", {
    description: "List the agents available to the director tool",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("director: /director-agents needs an interactive UI", "warning");
        return;
      }
      ctx.ui.notify(agentsListing(agents), "info");
    },
  });

  // One display block per child (Q80). A custom entry renders in the transcript but never
  // enters the LLM context, so the four children of a `tasks[]` call stop looking like one
  // message without paying for the digest twice.
  pi.registerEntryRenderer<StepEntry>("director-step", renderStepEntry);

  // The human's stop for a background job (Q85). A foreground run is stopped with Esc; a
  // Track whether `prepareArguments` repaired the call args, so `executeDirectorTool`
  // can warn the model that its input changed (e.g. JSON-string tasks → array).
  let argsWereNormalized = false;

  // background job outlives that signal, so it needs its own command.
  pi.registerTool({
    name: "director",
    label: "Director",
    description:
      "Orchestrate isolated Pi subagent sessions from a parent session: start children, hand them new tasks mid-run, switch their model, cancel, and run iterate-until-criterion loops. " +
      "Every run reports exact token, cost and elapsed-time figures; a ceiling is opt-in. " +
      "Background mode is the default: the call returns a jobId immediately and you are woken with the digest when it finishes — do not poll director-result. After starting a job, end your turn and wait; do not narrate progress. " +
      agentDescriptionSuffix,
    parameters: directorParameters,
    // Runs before schema validation, so a model that emits `tasks` as a JSON string is
    // repaired instead of rejected with `tasks.0: expected object, got string`.
    prepareArguments: (args) => {
      const result = normalizeToolArgs(args);
      argsWereNormalized = result.changed;
      return result.value as unknown as Static<typeof directorParameters>;
    },
    outputSchema: directorToolOutputSchema,
    promptSnippet: "director: orchestrate isolated subagent sessions with steer, cancel and live widget",
    promptGuidelines: [
      "Use director when the task decomposes into multiple independent sub-tasks that can run in parallel (`tasks`) or sequentially (`chain`), each with its own agent and tools.",
      "Use director when you need mid-run control over a child: steer (new task), switch model, cancel, or iterate-until a criterion is met.",
      "Use director when the work should continue in the background and deliver a wake-up digest when it finishes — do not poll director-result.",
      "Use director when different sub-steps need different agents (coder, reviewer, explorer, tester, security-auditor, worker) or different skills.",
      "Do not use director for a single, simple task that one agent can complete directly — that adds unnecessary orchestration overhead.",
      "Every director call reports tokens, cost and elapsed time per child and per session.",
      "Call /director-agents to see the full list of available agents before choosing one.",
      "After the tool result returns, wait for the user's next message; do not start new work on your own.",
    ],

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const allowKernel = pi.getFlag(ALLOW_KERNEL_FLAG) === "true" || readSettingsAllowKernel();
      const confirmKernel =
        !allowKernel && ctx.hasUI
          ? async (step: { label: string; agent: string; confinement?: string }): Promise<boolean> => {
              // Show a dialog the first time a kernel child is requested; once approved,
              // the result is cached for the session (kernelApproved).
              if (kernelApproved) return true;
              const choice = await ctx.ui.select(
                `Allow kernel confinement for "${step.label}"?`,
                ["Yes, approve kernel for this session", "No, use policy instead"],
              );
              if (choice === "Yes, approve kernel for this session") {
                kernelApproved = true;
                return true;
              }
              return false;
            }
          : undefined;
      try {
        return await executeDirectorTool(
          {
            pi,
            ctx,
            agents,
            sessionCounter,
            sessionLimits: sessionLimits(),
            concurrency: concurrency(),
            lastUserPrompt,
            budgetError,
            scheduleReport: wake.schedule,
            extensionEntry: EXTENSION_ENTRY,
            allowKernel,
            confirmKernel,
            confinement,
            argsWereNormalized,
          },
          params,
          signal,
          onUpdate,
        );
      } finally {
        argsWereNormalized = false;
      }
    },
    renderCall: (args, theme) =>
      renderCall(args, theme, (name) => {
        const agent = agents.find((entry) => entry.name === name);
        return agent === undefined ? true : (agent.tools ?? []).includes("write") || (agent.tools ?? []).includes("edit") || (agent.tools ?? []).includes("bash");
      }),
    renderResult: (result, options, theme) => renderResult(result.details as BriefDetails, options.expanded, theme),
  });

  /** Collect the result of a background director job (Q69). */
  pi.registerTool({
    name: "director-result",
    label: "Director Result",
    description:
      "Return the result of a background director job started with `director`. " +
      "You are woken automatically when a job finishes, so call this only to re-read a digest or to cancel a job; do not call it in a loop to wait. " +
      "While the job runs, returns status \"running\"; when finished, returns the full digest. " +
      "Pass `cancel: true` to stop a running job.",
    parameters: directorResultParameters,
    outputSchema: directorToolOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      return executeDirectorResultTool({ pi }, params);
    },
  });
}

/** Re-exported for the entry stub and for tests that need the flag names. */
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, type BriefOutcome };
