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
- **Session budget** — optional token and cost ceiling shared across all children
- **JSONL transcripts** — each background job writes a per-job transcript file for post-hoc debugging
- **Cross-extension API** — published via `Symbol.for("pi:service:agent-director")` so other Pi extensions can spawn and manage jobs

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

## JSONL transcripts

Each background job writes a transcript file as JSONL:

```
<tmpdir>/pi-agent-director-{uid}/{encoded-cwd}/{sessionId}/tasks/{jobId}.output
```

The first line is the initial user prompt; subsequent lines are appended as the child runs. Files are cleaned up automatically when the job finishes, errors, or is cancelled.

## Cross-extension API

Other Pi extensions can use `pi-agent-director` programmatically via the global symbol:

```typescript
const api = getSubagentsAPI(); // Symbol.for("pi:service:agent-director")
api.spawn({ task: "Check for stale TODOs", agent: "worker" });
api.listJobs();
api.abort(jobId);
api.steer(jobId, "new task");
api.hasRunning();
```

## Sandbox / confinement

`pi-agent-director` integrates with the optional `pi-confinement` Pi extension and the `pi-confinement-core` package to sandbox child spawns.

- **Optional peer dependency**: `pi-confinement-core` (`^0.1.0`, `optional: true`). When not installed, children run unsandboxed (passthrough) — zero runtime cost at the default `"none"` level.
- **Event-bus integration**: `src/confinement.ts` subscribes to `pi-confinement:state` on `pi.events` and detects pi-confinement via its `confinement_status` tool. Fail-closed: when pi-confinement reports `unavailable` (`probeError`), child spawns are refused rather than falling back to unsandboxed execution.
- **Precedence chain**: `step > call > agent > pi-confinement extension > none`. The `"unavailable"` level fails closed in `wrapWithSandboxArgv`.
- **Sandbox wrapping**: `wrapWithSandboxArgv()` loads the policy via `loadPolicy()` and wraps spawns via `wrapSpawn()`. `killTree()` kills a process tree for sandboxed children (Windows: `taskkill /F /T /PID`; POSIX: process-group `SIGKILL`).

## Installation

Install the extension in Pi:

### From GitHub

```
pi install https://github.com/VadimAib/pi-agent-director
```

or from a local checkout:

```
pi install ./index.ts
```

### From npm

Coming soon. The package is not yet published to npm. When released, install with:

```
npm install pi-agent-director
pi install pi-agent-director
```

or add it to your Pi settings under extensions.

## License

MIT.