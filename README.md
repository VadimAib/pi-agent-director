# pi-agent-director

One tool: `director`. Orchestrate isolated Pi subagent sessions from a parent session.

`pi-agent-director` lets a parent Pi session launch and manage multiple isolated subagent children. Instead of running one agent at a time, you can start several children in parallel, run them sequentially so each sees the previous output, hand a running child a new task mid-run, switch its model, cancel it, or run iterate-until-criterion loops — all while staying inside a shared session budget.

## What it does

- **Start isolated children** — each child runs in its own Pi session with its own budget, model, and permissions
- **Run in parallel** — up to 8 independent tasks, 4 at a time (`tasks[]`)
- **Run sequentially** — each step sees the previous step's output (`chain[]`)
- **Steer a running child** — send a new task or switch its model without restarting it (`steer`)
- **Cancel a child** — stop a running background job (`cancel`)
- **Iterate until criterion** — repeat a task until a condition is met (fixed keywords or sandboxed JS expression)
- **Session budget** — optional token, cost, and turn ceiling shared across all children
- **Persistent settings** — `maxConcurrent`, `defaultMaxTurns`, `graceTurns`, `directorAllowKernel` survive session restarts (personal `settings.json` + project `.pi/settings.json`)
- **Resume** — resume a previous session from a JSONL transcript (`resume` + `resumedStepIndex`)
- **Call context** — call-scoped context block prepended to the child prompt (`context`)
- **Call label** — call-level label for a single `task`, used in envelope and widget (`label`)
- **Worktree isolation** — run a child in a fresh temp directory with all tools disabled; `write`, `edit`, `bash` and the delegation tools are denied even if re-enabled (`isolated: true`, call- or step-level)
- **JSONL transcripts** — each background job writes a per-job transcript file for post-hoc debugging
- **Lifecycle events** — `director:started`, `director:activity`, `director:completed`, `director:failed`, `director:compacted` on `pi.events`
- **Cross-extension API** — published via `Symbol.for("pi:service:agent-director")` (raw) and versioned envelope at `Symbol.for("pi:service:agent-director:v1")`
- **Pre-built bundle** — `npm run build` produces `dist/` for faster cold starts



## When to use `director`

`director` is for **orchestrating multiple isolated subagent sessions** from a parent
session. Use it when you need to do more than start a child and read its digest:

- Start several children in parallel (`tasks[]`) or sequentially (`chain[]`), each with its
  own agent, model, and permissions.
- Hand a running background job a new task mid-run (`steer`), switch its model, or cancel
  it individually (`cancel`).
- Iterate a child until a criterion is met (fixed keywords or a sandboxed JS expression).
- Run in the background by default and get woken with the digest when the job finishes —
  do not poll `director-result`.
- Keep a shared session budget across all children, with per-child and per-call ceilings.
- Resume a previous session from a JSONL transcript (`resume` + `resumedStepIndex`).
- Prepend a call-scoped context block to each child's prompt (`context`).
- Run a child in an isolated temporary directory with write/edit/bash denied (`isolated`).

If you only need one bounded delegation — start a child, wait for its digest, and there is
no mid-run control — that is simpler delegation. `director` is for when you need to manage
children while they run.

## /director-agents command

Run `/director-agents` in your Pi session to see the full list of available subagents with their tools and descriptions:

```
/director-agents
```

This is useful when you need to pick an agent name for a `director` call but don't want to re-read the tool description or the system-prompt catalog section.

## How to use

Call the `director` tool from your Pi session. Exactly one of `task`, `tasks`, `chain`, `steer`, or `cancel` is required per call.

### Single task

```json
{
  "task": "Review the code in src/ and report any issues",
  "agent": "worker"
}
```

### Parallel tasks

```json
{
  "tasks": [
    { "task": "Check for typos in README.md", "agent": "worker" },
    { "task": "Find unused imports in src/", "agent": "worker" }
  ]
}
```

### Sequential chain

```json
{
  "chain": [
    { "task": "Summarize the project structure", "agent": "worker" },
    { "task": "Based on the summary, list the top 3 risks", "agent": "worker" }
  ]
}
```

### Steer a running job

```json
{
  "steer": { "jobId": "director-123", "task": "Now also check for performance issues" }
}
```

### Cancel a job

```json
{
  "cancel": { "jobId": "director-123" }
}
```

### With budget ceiling

```json
{
  "task": "Analyze the whole codebase",
  "maxTokens": 50000,
  "maxCostUsd": 1.00
}
```

### With call context

```json
{
  "task": "Review the code in src/",
  "context": "Focus on security issues only. Do not suggest refactoring."
}
```

### With call-level label (single task)

```json
{
  "task": "Check for typos",
  "label": "typo-check"
}
```

### With resume

```json
{
  "resume": "/path/to/session.jsonl",
  "resumedStepIndex": 2,
  "tasks": [
    { "task": "Continue from step 2" }
  ]
}
```

### With worktree isolation

```json
{
  "task": "Modify files safely",
  "agent": "coder",
  "isolated": true
}
```
`isolated` is a call-level field (applies to every step unless a step overrides it, like `model` and `confinement`) and can also be set per step in `tasks[]`/`chain[]` or in an agent's `.pi/agents/<name>.md` frontmatter:

```yaml
isolated: true
```

Precedence: `step > call > agent frontmatter`. An isolated child runs in a fresh temporary directory (its session cwd, visible in the digest's `isolated` field) with every tool disabled; `write`, `edit`, `bash`, `director` and `director-result` are additionally denied by `--exclude-tools`, so the child cannot modify files outside the temp dir or spawn non-isolated grandchildren. Without `pi-confinement-core` there is no path-based read sandbox — isolation guarantees *no writes/execution outside the temp dir*, not read access control.

### With max turns (from settings)

```json
{
  "task": "Do something",
  "maxTurns": 5
}
```
Or set `defaultMaxTurns` in `settings.json` / `.pi/settings.json`.



### Background mode: endTurn and STOP instruction

When `director` runs in background mode (the default), the result carries:

- **`endTurn: true`** in `structuredContent` — a signal to the parent model that it should end its turn and wait for the wake-up digest instead of continuing to work.
- An explicit **STOP instruction** in the result text: `STOP — do not poll director-result, do not check on the children, do not start new work. End your turn now and wait for the wake-up message with the digest.`

This prevents the parent agent from polling for results or starting duplicate work while children are running.

## JSONL transcripts

Each background job writes a transcript file as JSONL:

```
<tmpdir>/pi-agent-director-{uid}/{encoded-cwd}/{sessionId}/tasks/{jobId}.output
```

The first line is the initial user prompt; subsequent lines are appended as the child runs. Files are cleaned up automatically when the job finishes, errors, or is cancelled.

## Persistent settings

Operational settings survive session restarts. They are stored in two layers:

- **Personal (global)**: `~/.pi/settings.json` (or the Pi agent dir)
- **Project**: `.pi/settings.json` (after project trust)

Project settings override personal settings by name. Corrupt files fall back to defaults.

Supported fields:

| Field | Default | Description |
|-------|---------|-------------|
| `maxConcurrent` | `4` | Max concurrent children in `tasks[]` mode |
| `defaultMaxTurns` | `0` (unlimited) | Max turns per child session |
| `graceTurns` | `1` | Extra turns after wrap-up before abort |
| `directorAllowKernel` | `false` | Allow kernel-level confinement for children |

## Budget model

Each `BriefOutcome` carries a `budgetSource` field naming where the effective ceiling came from:

| Value | Meaning |
|-------|---------|
| `call` | Call-level `maxTokens`/`maxCostUsd` set the ceiling |
| `agent` | Agent frontmatter `max_tokens`/`max_cost_usd` set the ceiling |
| `session` | Session-level `--director-max-tokens` / `--director-max-cost-usd` set the ceiling |
| `none` | No ceiling; bounded only by context window and caller abort |

`max_cost_usd` is enforced only when the provider reports cost (`cost.totalFromProvider === true`); otherwise the USD ceiling is advisory.

## Lifecycle events

`pi-agent-director` publishes events on `pi.events` that other extensions can subscribe to:

| Event | Payload |
|-------|---------|
| `director:started` | `{ jobId, label, agent, mode, startedAt }` |
| `director:activity` | `{ jobId, label, stepIndex, totalSteps, tokens, contextPercent }` |
| `director:completed` | `{ jobId, label, status, tokens, cost, durationMs, contextPercent }` |
| `director:failed` | `{ jobId, label, error, durationMs }` |
| `director:compacted` | `{ jobId, tokens }` |

## Cross-extension API

Other Pi extensions can use `pi-agent-director` programmatically via the global symbol:

```typescript
// Raw API (backward compatible)
const api = getSubagentsAPI(); // Symbol.for("pi:service:agent-director")
api.spawn({ task: "Check for stale TODOs", agent: "worker" });
api.listJobs();
api.abort(jobId);
api.steer(jobId, "new task");
api.hasRunning();

// Versioned envelope (protocol v1)
const envelope = getSubagentsAPIVersioned(); // Symbol.for("pi:service:agent-director:v1")
// envelope.v === 1
// envelope.api is the same SubagentsAPI
```

## Sandbox / confinement

`pi-agent-director` integrates with the optional `pi-confinement` Pi extension and the `pi-confinement-core` package to sandbox child spawns.

- **Optional peer dependency**: `pi-confinement-core` (`^0.1.0`, `optional: true`). When not installed, children run unsandboxed (passthrough) — zero runtime cost at the default `"none"` level.
- **Event-bus integration**: `src/confinement.ts` subscribes to `pi-confinement:state` on `pi.events` and detects pi-confinement via its `confinement_status` tool. Fail-closed: when pi-confinement reports `unavailable` (`probeError`), child spawns are refused rather than falling back to unsandboxed execution.
- **Precedence chain**: `step > call > agent > pi-confinement extension > none`. The `"unavailable"` level fails closed in `wrapWithSandboxArgv`.
- **Sandbox wrapping**: `wrapWithSandboxArgv()` loads the policy via `loadPolicy()` and wraps spawns via `wrapSpawn()`. `killTree()` kills a process tree for sandboxed children (Windows: `taskkill /F /T /PID`; POSIX: process-group `SIGKILL`).

## Specialized agents

The package ships with specialized agents in `.pi/agents/`:

| Agent | Tools | Purpose |
|-------|-------|---------|
| `worker` | read, grep, find, ls, bash | General-purpose subagent |
| `searcher` | web_search, web_fetch, read, grep, find, ls, write | Web search; records sourced findings in `sources/NN-slug.md` |
| `reviewer` | read, grep, find, ls | Code review and quality analysis |
| `explorer` | read, grep, find, ls | Code exploration and discovery |
| `coder` | read, edit, write, bash | Code writing and modification |
| `tester` | read, bash, grep | Test writing and execution |
| `security-auditor` | read, grep, find, ls | Security audit and vulnerability scanning |

## Skills

Skills can be armed per-call via `skills` parameter. Ships with:

| Skill | Purpose |
|-------|---------|
| `code-review` | Review code for correctness and best practices |
| `test-writing` | Write and verify tests |
| `security-scan` | Scan for security vulnerabilities |

## Build

For faster cold starts, build a pre-bundled JS output:

```
npm run build
```

This produces `dist/` via `tsc`. The `pi.extensions` entry can then point to `./dist/index.js` instead of `./index.ts` (raw TS via jiti).

## Installation

### For Pi users (install into Pi)

Install the extension directly from npm:

```
pi install npm:pi-agent-director
```

Published at `pi-agent-director@1.5.0`. No separate `npm install` is needed — `pi install` fetches the package from npm and registers it in Pi.

Or add it to your Pi settings under extensions.

Other sources:

```
pi install https://github.com/VadimAib/pi-agent-director
pi install ./index.ts          # from a local checkout
```

Verify it installed:

```
pi list
```

### For package developers (work on the source)

Do **not** run `npm install pi-agent-director` inside the `pi-agent-director` repository — that adds the package as a dependency of itself (self-dependency, which is meaningless).

Instead:

```
npm install             # installs dev dependencies only
pi install ./index.ts   # registers the local extension in Pi
```

> **Note for developers:** if you are working inside the `pi-agent-director` repository itself, do **not** run `npm install pi-agent-director` — that would add the package as a dependency of itself. Use plain `npm install` to install dev dependencies, and `pi install ./index.ts` to register the extension in Pi.

## Working with subagents

`director` orchestrates isolated subagent sessions, but it does not enforce a division
of labor between parent and child. Keep these rules from production sessions:

- **Search with subagents, write with the parent.** Subagents gather excerpts with URLs;
  the parent agent performs `write`/`edit` into `sources/NN-slug.md`. Do not trust a
  subagent's claim that it wrote a file — verify the file exists before relying on it.
- **Name the tool correctly**: the result-collection tool is `director-result` (with a
  hyphen), not `director_result`. A background job is kept until its digest is read once;
  after that it is removed from the store. Do not poll — you are woken with the digest.
- **Pick agents with `/agents`**: run `/agents` before choosing an agent name.
  `searcher` ships with the package; `scout` is not guaranteed to exist in every checkout.
- **Own the source numbering**: `sources/NN-slug.md` numbering is the single source of
  truth. The parent agent checks for collisions before writing; reused numbers must be
  renumbered to unique zero-padded `NN`.
- **Skip orchestration for small jobs**: for small amounts of information, gather
  directly in the parent session instead of launching `director`. Subagents are best for
  clarifying excerpts with URLs that the parent then moves into `sources/`.

## License

MIT.