# pi-agent-director

One tool: `director`. Orchestrate isolated Pi subagent sessions from a parent session.

`pi-agent-brief` launches parallel sessions and returns a bounded digest. `pi-agent-director` goes one level up: the **parent session manages the children** — it can hand them new tasks mid-run, switch their model, cancel, steer, and run iterate-until-criterion loops — while every child stays inside the parent's session budget.

## What the director does

- Starts isolated `agent` children via its own `RpcClient` spawning
- Sends a running child a **new task** without restarting it (`steer`)
- Switches a child's **model mid-run**
- Cancels individual children or the whole job
- Runs **iterate-until-criterion** loops under a shared session ceiling
- Shows one live row per child (widget / custom entries)
- Reports exact tokens, cost and elapsed time per child and per session

## What's new in this session

Two features were added (Q6b, Q7b), both verified with unit tests:

### 1. SubagentsAPI — cross-extension API

Published via `Symbol.for("pi:service:agent-director")` on `globalThis` (gotgenes pattern, director-specific key, no conflict with `pi-subagents:manager`).

Methods:

| Method | Description |
|--------|-------------|
| `spawn(options)` | Start a background director job; returns `jobId` immediately |
| `getRecord(jobId)` | Snapshot of a job's current state |
| `listJobs()` | All tracked jobs, most recent first |
| `abort(jobId)` | Stop a running job; returns `false` if not found / not running |
| `steer(jobId, task)` | Hand a running job a new task via the child's `followUp` channel; returns `false` if not found |
| `hasRunning()` | Whether any job is currently running |

Published at extension `session_start`, removed from `globalThis` on `session_shutdown`. The existing `pi.events` steer channel is kept as an addition, not a replacement.

### 2. JSONL output file transcripts

Per-job transcript files written as JSONL, following the gotgenes `output-file.ts` pattern.

Path layout:

```
tmpdir()/pi-agent-director-{uid}/{encoded-cwd}/{sessionId}/tasks/{jobId}.output
```

- Initial user prompt written as the first JSONL line
- One JSONL entry appended per usage-bearing event from the child
- File cleaned up on job completion, error, cancel, or session shutdown

## Commands

- `npm install` — install dependencies once
- `npm run typecheck` — `tsc --noEmit`, the check that proves a change is safe
- `npm test` — `vitest run`, full unit suite plus harness evidence
- `npm run test:harness` — headless dispatch scenarios against a fake `RpcClient`
- `pi -ne -e ./index.ts` — load the checkout in a throwaway session
- `pi auth check --provider kilofree` — verify provider readiness before a model run

## Layer map

| Module | Responsibility |
|--------|----------------|
| `src/index.ts` | Wiring and lifecycle only; publishes SubagentsAPI at `session_start`, cleans up on `session_shutdown` |
| `src/schema.ts` | JSON schema; pure data |
| `src/director-tool.ts` | Plan validation, job lifecycle, envelope; creates/cleans up JSONL output files per background job |
| `src/director-result-tool.ts` | Reads the job store, never dispatches |
| `src/tool.ts` | Mode validation, dispatch; passes output-file options through `DispatchDeps` |
| `src/runner.ts` | The only module allowed to touch `RpcClient` or a child process; writes JSONL entries |
| `src/subagents-api.ts` | SubagentsAPI interface, accessors (`publishSubagentsAPI` / `getSubagentsAPI`), factory |
| `src/output-file.ts` | JSONL output file utilities: `encodeCwd`, `createOutputFilePath`, `writeInitialEntry`, `appendEntry`, `cleanupOutputFile` |
| `src/permissions.ts` | Pure rule evaluation plus `realpath` and `enforceToolCall` |
| `src/budget.ts` | Pure arithmetic over accumulated usage; no process or clock access |
| `src/records.ts` | The only module calling `pi.appendUsage` / `pi.appendEntry`, plus session restore |
| `src/result.ts` | Truncation, envelope, `outputSchema`; pure formatting |
| `src/ui.ts` | Rendering only; never dispatches work |
| `src/jobs.ts` | Background job store; no rendering, no dispatch |
| `src/live.ts` | Live step widget and progress text; rendering only |
| `src/steer.ts` | Parent → child control channel (new tasks, model switch, cancel) via `pi.events` |
| `src/criterion.ts` | Iterate-until criterion parsing and evaluation |
| `src/wake.ts` | Background-job wake-up: debounce, busy/dialog gates |
| `src/agents.ts`, `src/skills.ts` | Resolution and validation; no side effects |

## Verification

- `npm run typecheck` — passes (`tsc --noEmit`)
- `npm test` — 119 tests across 7 files, all green
- `npm run test:harness` — 7 scenarios, exit 0
- `pi -ne -e ./index.ts` loads under real `pi` 1.11.0; model run verified on `kilofree/nvidia/nemotron-3.5-super-vl:free`

## Release

Phase 5 — `npm publish` — pending explicit human yes (remote write).

Published on GitHub: https://github.com/VadimAib/pi-agent-director (branch `main`, version `0.1.0`).

## License

MIT.

---

Last updated: 2025-01-15, version 0.1.0
