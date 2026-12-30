/**
 * schema.ts — the JSON schemas of the `director` and `director-result` tools.
 *
 * Pure data: no host import, no logic. `index.ts` registers the tools with these schemas,
 * and `prepareArguments` (in `tool.ts`) repairs a JSON-string array before validation.
 */

import { Type } from "typebox";

const confinementSchema = Type.Optional(
  Type.Union([Type.Literal("none"), Type.Literal("policy"), Type.Literal("kernel")], {
    description:
      "Confinement level for this child: none (no sandbox), policy (advisory in-process guard), or kernel (real process boundary, slower; requires --director-allow-kernel). Overrides the call, the agent and the pi-confinement extension level. Absent inherits.",
  }),
);

const stepSchema = Type.Object(
  {
    agent: Type.Optional(Type.String()),
    task: Type.String(),
    label: Type.Optional(Type.String()),
    writes: Type.Optional(
      Type.Boolean({
        description: "True if the step may write; false runs it in parallel with other steps.",
      }),
    ),
    skills: Type.Optional(
      Type.Array(Type.String(), {
        description: "Skills for this step only; unioned with agent and call-level skills.",
      }),
    ),
    model: Type.Optional(
      Type.String({
        description:
          "Model for this step only, as provider/model-id. Overrides the call, the agent and the parent session.",
      }),
    ),
    maxTokens: Type.Optional(Type.Number()),
    maxCostUsd: Type.Optional(Type.Number()),
    confinement: confinementSchema,
    /** When true, the child runs in an isolated temporary directory with only built-in tools. */
    isolated: Type.Optional(Type.Boolean()),
    /** Working directory for this child, relative to the project root or absolute.
     *  Must resolve inside the project root (symlinks and `..` escapes are rejected).
     *  Defaults to the parent session's `cwd`. */
    cwd: Type.Optional(
      Type.String({
        description:
          "Working directory for this child, relative to the project root or absolute. Must resolve inside the project root (symlinks and `..` escapes are rejected). Defaults to the parent session's `cwd`.",
      }),
    ),
    /** When true, pass `--no-context-files`/`-nc` to the child so PI does not load
     *  AGENTS.md/CLAUDE.md from the child's cwd. Default false (PI auto-discovers
     *  context files from the child's cwd and its ancestors). */
    noContextFiles: Type.Optional(Type.Boolean()),
  },
  {
    required: ["task"],
    examples: [
      { task: "Find sources on tokens vs strings", agent: "searcher" },
      { task: "Review src/ for typos", agent: "reviewer", label: "typo-check" },
    ],
  },
);

export const directorParameters = Type.Object({
  task: Type.Optional(Type.String({ description: "The task for one child." })),
  tasks: Type.Optional(
    Type.Array(stepSchema, {
      description: "Independent tasks, up to 8, four at a time.",
      examples: [
        [
          { task: "Search for sources on tokens vs strings", agent: "searcher" },
          { task: "Summarize findings", agent: "worker" },
        ],
      ],
    }),
  ),
  chain: Type.Optional(
    Type.Array(stepSchema, {
      description: "Sequential steps; each sees the previous step's output.",
    }),
  ),
  steer: Type.Optional(
    Type.Object(
      {
        jobId: Type.String({ description: "Job id of a running background job." }),
        task: Type.String({ description: "New task to hand the running child mid-run." }),
        criterion: Type.Optional(
          Type.String({
            description:
              "Iterate-until criterion: fixed keyword (complete, no_errors, budget_not_exceeded, max_steps_reached) or a sandboxed JS expression evaluated after each step.",
          }),
        ),
      },
      { required: ["jobId", "task"] },
    ),
  ),
  cancel: Type.Optional(
    Type.Object(
      {
        jobId: Type.String({ description: "Job id of a running background job to cancel." }),
      },
      { required: ["jobId"] },
    ),
  ),
  /** Call-level label for a single `task` (mode `task`). Used in the envelope and widget instead of the agent name. */
  label: Type.Optional(Type.String({ description: "Call-level label for the single task." })),
  /** Call-scoped context block prepended to the child prompt (mode `task`, `tasks`, `chain`). */
  context: Type.Optional(
    Type.String({ description: "Context block prepended to the child prompt." }),
  ),
  /** Path to a prior session JSONL file to resume from. Requires `resumedStepIndex`. */
  resume: Type.Optional(Type.String({ description: "Path to a prior session JSONL file to resume from." })),
  /** Index of the step to reopen when resuming; requires `resume`. Must be within the step range. */
  resumedStepIndex: Type.Optional(
    Type.Number({ description: "Step index to reopen when resuming; requires `resume`." }),
  ),
  skills: Type.Optional(Type.Array(Type.String(), { description: "Skills to arm." })),
  model: Type.Optional(
    Type.String({
      description:
        "Model for every step in this call, as provider/model-id. A step's own `model` wins; absent inherits the agent's model or the parent session's.",
    }),
  ),
  maxTokens: Type.Optional(
    Type.Number({ description: "Per-session token ceiling (opt-in; --director-max-tokens)." }),
  ),
  maxCostUsd: Type.Optional(
    Type.Number({ description: "Per-session USD ceiling, enforced only when the provider reports cost." }),
  ),
  timeoutMs: Type.Optional(Type.Number({ description: "Wall-clock checkpoint; the session survives for resume." })),
  confinement: confinementSchema,
  /** Call-level isolation: applies to every step of the call unless a step overrides it. */
  isolated: Type.Optional(
    Type.Boolean({
      description:
        "When true, every child of this call runs in an isolated temporary directory with write, execute and delegation tools denied. A step's own isolated value wins; the agent's frontmatter applies when neither is set.",
    }),
  ),
});

export const directorResultParameters = Type.Object({
  jobId: Type.Optional(Type.String({ description: "Job id returned by a background director call." })),
  cancel: Type.Optional(
    Type.Boolean({ description: "Stop a running job instead of collecting it." }),
  ),
});
