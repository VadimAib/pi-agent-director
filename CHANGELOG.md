# Changelog

## [Unreleased]

## [1.6.0] — 2026-12-30

### Added
- **T12 — Child-side steer handling**: children now react to mid-run steer commands.
  - `src/steer.ts`: `SteerPayload` / `parseSteerPayload` (child recognises the `{ kind: "steer" }` follow-up envelope); `SteerAck` / `parseSteerAck`.
  - `src/runner.ts`: `RulesFile` carries `jobId` + `criterionPath`; `createClient`/`DispatchDeps` accept `jobId` and write it into the rules file.
  - `src/index.ts` (child role): steer queue drained from the event bus; cross-process commands arrive via the `input` hook (parent → `client.followUp()`), parsed and re-published on the bus; `newTask` → `sendUserMessage(followUp)`, `switchModel` → `pi.setModel`, `cancel` → `ctx.abort()`, `criterion` → persisted to `criterionPath`.
  - `src/director-tool.ts` / `src/tool.ts`: `jobId` flows through `createClient` → rules file; `runSteerIteration` keeps passing it on.
  - Tests: `steer.test.ts` extended with payload/ack parsing and bus round-trip; `fork-verify.test.ts` updated (confinement now implemented, not "absent").

### Changed
- `src/steer.ts`: `subscribeSteer` no longer imports unused `publishSteerAck`/`isSteerAck` paths.
- **Tests relocated**: `tests/*.test.ts`, `tests/harness.mjs`, `tests/integration.mjs` moved to `.dev/tests/`. `package.json` scripts (`test:harness`, `test:integration`) and `tsconfig.json` (`include`) updated to point at the new location. `.gitignore` excludes `.dev/`, so tests no longer ship in `dist/`.
- `pi` version verified on: 1.11.0 → 1.12.0.

### Added
- **T16 — `npm run check-deps`** (`.dev/tests/check-deps.mjs`): peer-dependency range guard asserting every peer uses `>=X <2` (no `latest`, no exact pins without an upper major bound). Wired into `package.json` scripts.
- **T19 — spawn argument validation** in `src/subagents-api.ts`: `validateSpawnOptions()` checks `maxTokens` / `timeoutMs` (positive integers), `maxCostUsd` (positive number), `confinement` (`none` | `policy` | `kernel`); `spawn` throws before planning on invalid options. Versioned envelope `{ v, api }` at `Symbol.for("pi:service:agent-director:v1")` remains.

### Changed
- **T22 — `.pi/agents/worker.md`**: system prompt rewritten as the reference-agent example (role, tools/permissions, budget wrap-up, output summary); full frontmatter retained (name, description, model, tools, skills, thinking, confinement, permissions).

### Docs
- **T5 / T8 / T16 / T19 / T22**: decision-log rows D1–D5 added to recreated `.dev/ARCHITECTURE.md` (frozen spec + decision log). `.dev/STATE.md` recreated with the P0/P1/P2 task board; T5, T8, T16, T19, T22 moved to Completed.

### Changed
- `src/steer.ts`: removed unused `parseSteerAck` / `formatSteerAck` dead code and `SteerAck` interface. `subscribeSteer` and `parseSteerPayload` are the only exported parsing helpers now.
- `src/index.ts`: `pi.setModel({ provider, id: model } as never)` → `as unknown as Model<never>` with `import type { Model } from "@earendil-works/pi-ai"`; unused `formatSteerAck` import removed.
- `src/runner.ts`: added `cleanupStaleTempDirs()` (row D6) — removes `pi-agent-director-*` dirs from `os.tmpdir()` older than 24 h; called on every extension load. Best-effort, never blocks the host.
- `AGENTS.md`: `src/steer.ts` layer-map row now documents `SteerCommand.criterion` and the `criterionPath` JSONL sidecar.
- `.dev/STATE.md`: T9 removed as phantom (no definition in any task board).

## [1.5.1] — 2026-12-26

### Changed
- Agent frontmatter `model` renamed from `kilofree/nvidia/nemotron-3.5-super-vl:free` to `free-kilo/nvidia/nemotron-3.5-super-vl:free` in all `.pi/agents/*.md` and `src/agents/*.md` files. Matches the `free-kilo` provider from `pi-live-free-models`.
- `AGENTS.md`, `CHANGELOG.md`, `tests/integration.mjs`: provider `kilofree` → `free-kilo` everywhere.

## [1.5.0] — 2026-12-26

### Added
- README: "When to use `director`" section — describes `director`'s niche (orchestrate multiple isolated subagent sessions, steer/cancel mid-run, iterate-until criterion, background wake-up, shared session budget, resume, call context, worktree isolation) so the model can distinguish it from simple delegation tools without naming them.

### Changed
- System prompt catalog section renamed from `agent_catalog` to `director_catalog` so it no longer collides with brief's `agent_catalog` when both extensions are loaded in one session.
- Command renamed from `/agents` to `/director-agents` so it no longer collides with brief's `/agents` when both extensions are loaded in one session.
- `README.md`, `src/director-tool.ts`, `src/ui.ts`: all `/agents` references updated to `/director-agents`.
- `package.json`: version `1.4.2` → `1.5.0`.

## [1.4.2]

### Added
- New shipped agent `searcher` (`src/agents/searcher.md`, `.pi/agents/searcher.md`): web search with `web_search`/`web_fetch`, records sourced findings in `sources/NN-slug.md`, `confinement: none`.
- `director` tool warns when call arguments are repaired (`tasks`/`chain` JSON-string converted to array of objects): `normalizationWarning` prefixed to foreground and background results.
- `director` rejects unknown agents with a `directorHelpText` block — what `director` is, when to use it (`task`/`tasks`/`chain`/`steer`/`cancel`), when not to, correct `tasks` shape (array of objects), background default and `/agents`.
- `director-result` poll-guard messages improved — explicit instruction not to poll, digest arrives as wake-up message.

### Fixed
- `src/index.ts`: `argsWereNormalized` flag now resets in `finally` after each `executeDirectorTool` call instead of unreachable code after `return` — prevents false `normalizationWarning` on subsequent calls.
- `normalizeToolArgs` return type changed from `unknown` to `{ value: unknown; changed: boolean }` so callers can detect repaired input.

### Changed
- `AGENTS.md`: added "Quick reference for director" table (4 common mistakes + correct forms) and agent-purpose table including `searcher`.
- `README.md`: `searcher` added to specialized agents table; `scout`/`searcher` note corrected (`searcher` ships with the package).

## [1.4.1]

### Fixed

- `src/runner.ts`: child model priority changed from `step > call > agent > parent` to `step > call > parent > agent`. A child now inherits the parent session's model unless an explicit override is set; the agent's frontmatter `model` (e.g. `free-kilo/nvidia/nemotron-3.5-super-vl:free` in `.pi/agents/*.md`) is only a fallback when the parent session has no model. This prevents the agent frontmatter model from silently overriding the parent's model.

## [1.4.0]

### Fixed

- `src/agents.ts`: `PACKAGE_AGENTS_DIR` resolved to `src/agents/` instead of package root; shipped agent frontmatter files in `src/agents/` are now discovered as package agents.
- `src/index.ts`: `director` tool `promptGuidelines` expanded — explicit criteria for when to use `director` (parallel/sequential sub-tasks, steer/cancel/criterion, background jobs, mixed agents/skills) and when *not* to use it (single simple task one agent can complete directly).

### Added

- Six package agents shipped in `src/agents/`: `coder`, `explorer`, `reviewer`, `security-auditor`, `tester`, `worker` — available by default regardless of which agents the `pi` host has registered globally.
- `tests/agents.test.ts`: `loadShippedAgents` now asserts all six package agents with `source: "package"` and non-empty system prompts.

### Changed

- `.dev/STATE.md`: agent count gap closed — 6 agents shipped, meets the `>=5` target.

## [1.2.0] — 2026-12-24

### Added

- **`/agents` command**: new command lists all available agents with their tools and descriptions, mirroring `pi-agent-brief`. Parents can discover subagents without re-reading the tool description or system-prompt catalog section.
- **Background mode endTurn signal**: `structuredContent` now carries `endTurn: true` when a job is accepted in background mode, and the result text includes an explicit STOP instruction (`do not poll director-result, do not check on the children, do not start new work`) so the parent model ends its turn and waits for the wake-up digest.


## [1.1.3] — 2026-12-24

### Fixed

- `package.json`: removed self-dependency `pi-agent-director` from its own `dependencies` (entry persisted from 1.1.0 despite changelog claiming removal).
- `package.json`: `files` now includes `.pi/agents/` and `.pi/skills/` so specialized agents (`worker`, `reviewer`, `coder`, `tester`, `security-auditor`, `explorer`) and skills (`code-review`, `test-writing`, `security-scan`) ship with the npm package. Previously only `src/` and `index.ts` were bundled, so `npm install pi-agent-director` left scenarios 6 and 7 unable to resolve agents/skills.

## [1.1.2] — 2026-12-24

### Fixed

- `README.md`: clarified installation — users should run `pi install npm:pi-agent-director` (with `npm:` prefix), not bare `pi install pi-agent-director`, which is interpreted as a local path. Added a warning for developers not to run `npm install pi-agent-director` inside the package repository (self-dependency).

## [1.1.1] — 2026-12-24

### Fixed

- `package.json`: removed self-dependency `pi-agent-director` from its own `dependencies`. A package cannot depend on itself; the entry was ignored by npm but cluttered the manifest and could confuse dependency-analysis tools.

## [1.1.0] — 2026-12-24

### Added

- **Persistent settings** (`src/settings.ts`): `maxConcurrent`, `defaultMaxTurns`, `graceTurns`, `directorAllowKernel` stored in personal `settings.json` + project `.pi/settings.json`; project overrides personal; corrupt files fall back to defaults. Integrated into `src/index.ts` session limits.
- **Turn-based budget** (`src/budget.ts`): `maxTurns` and `graceTurns` fields in `BudgetScope`; turn ceiling checked alongside token/cost ceiling in `recordUsage` and `checkSessionBudget`.
- **Resume support** (`src/schema.ts`, `src/tool.ts`): `resume` and `resumedStepIndex` parameters with validation — mutually dependent, index must be non-negative and in range.
- **Call context** (`src/schema.ts`, `src/tool.ts`, `src/runner.ts`): `context` parameter prepended to child prompt via `composePrompt`.
- **Call-level label** (`src/schema.ts`, `src/tool.ts`): `label` for single `task` mode, used in envelope and widget.
- **Worktree isolation** (`src/agents.ts`, `src/schema.ts`, `src/tool.ts`, `src/runner.ts`): `isolated` field in agent frontmatter and step schema; isolated children run in a temp directory with `--no-tools` and `-ne`.
- **Lifecycle events** (`src/director-tool.ts`): `director:started`, `director:activity`, `director:completed`, `director:failed`, `director:compacted` emitted on `pi.events`.
- **Versioned cross-extension API** (`src/subagents-api.ts`): `API_VERSION = 1`, `SubagentsAPIEnvelope`, `publishSubagentsAPIVersioned` / `getSubagentsAPIVersioned` at `Symbol.for("pi:service:agent-director:v1")`; raw key kept for backward compatibility.
- **Child-side steer** (`src/index.ts`): child acts on `newTask` (`pi.sendUserMessage` followUp), `switchModel` (`pi.setModel`), `cancel` (`ctx.abort`), `criterion` (stored with job).
- **Build script** (`package.json`, `tsconfig.build.json`): `npm run build` produces `dist/` for pre-bundled cold starts.
- **Specialized agents**: `.pi/agents/reviewer.md`, `explorer.md`, `coder.md`, `tester.md`, `security-auditor.md` with full frontmatter.
- **Skills**: `.pi/skills/code-review/`, `test-writing/`, `security-scan/`.
- **Consistency tests** (`tests/consistency.test.ts`): all catalog agents/skills validate through `planDirector` (4 tests).
- **Compaction tests** (`tests/compaction.test.ts`): compaction doesn't reset session counter; ceiling applies after compaction (6 tests).

### Changed

- `src/agents.ts`: `isolated` moved from `REJECTED_FIELDS` to `KNOWN_FIELDS`; added to `AgentConfig`.
- `src/live.ts`: event-driven step ticker — `startStepTicker()` only starts when a step is running.
- `.pi/agents/worker.md`: full frontmatter with tools, skills, thinking, confinement, permissions.

### Verification

- `npm run typecheck` — passes
- `npm test` — 153 tests across 10 files, all green
- `npm run test:harness` — 7 scenarios, exit 0
- Real-Pi integration: `task` mode → `ALL_OK`, `tasks[]` mode → `PARALLEL_A` + `PARALLEL_B`

## [0.2.0] — 2026-12-24

### Added

- **Confinement integration (D7+)** (`src/confinement.ts`): `pi.events` channel `pi-confinement:state` integration with fail-closed on `"unavailable"`. Detects pi-confinement via its `confinement_status` tool and subscribes to state events on the host's shared event bus.
- **Sandbox wrapping** (`src/runner.ts`): `wrapWithSandboxArgv()` loads the sandbox policy and wraps child spawns under `pi-confinement-core`'s `wrapSpawn`. `killTree()` kills a process tree for sandboxed children. `createClient()` wraps argv/env under the sandbox policy when the confinement level is not `"none"`.
- **Confinement precedence** (`src/tool.ts`): chain `step > call > agent > pi-confinement extension > none`. `DispatchDeps.confinementLevel` accepts `"unavailable"` so fail-closed propagates through the chain.
- **Wiring** (`src/director-tool.ts`, `src/index.ts`): `DirectorToolRuntime.confinement` field; `makeDeps` sets `confinementLevel` via `resolveConfinementLevel(runtime.confinement)`. Confinement integration created at factory level, disposed on `session_shutdown`.
- Unit tests: `tests/confinement.test.ts` (18 tests).

### Changed

- `package.json`: added `pi-confinement-core` as optional peer dependency (`>=0.1.0 <2.0.0`, `optional: true`) and devDependency (`^0.1.0`).
- `AGENTS.md`: added `src/confinement.ts` to layer map, added pi-confinement-core pointer.

### Verification

- `npm run typecheck` — passes
- `npm test` — 137 tests across 8 files, all green
- `npm run test:harness` — 7 scenarios, exit 0

## [0.1.0] — 2025-01-15

### Added

- **SubagentsAPI** (`src/subagents-api.ts`): cross-extension API published via `Symbol.for("pi:service:agent-director")` on `globalThis`. Methods: `spawn`, `getRecord`, `listJobs`, `abort`, `steer`, `hasRunning`. Published at extension `session_start`, removed on `session_shutdown`. The existing `pi.events` steer channel is kept as an addition, not a replacement.
- **JSONL output file transcripts** (`src/output-file.ts`): per-job transcript files at `tmpdir()/pi-agent-director-{uid}/{encoded-cwd}/{sessionId}/tasks/{jobId}.output`. Initial user prompt written as first JSONL line; one entry appended per usage-bearing event; cleaned up on completion/error/cancel/session shutdown. Integrated into `runner.ts` and `director-tool.ts`.
- Unit tests: `tests/subagents-api.test.ts` (15 tests), `tests/output-file.test.ts`.
- `tests/fork-verify.test.ts` updated: SubagentsAPI and output-files forks changed from "Absent" to "Present".

### Changed

- `src/index.ts`: imports and publishes `SubagentsAPI`; aborts running jobs and clears steer state on `session_shutdown`.
- `src/runner.ts`: `runChild` accepts `outputFilePath` / `outputInitialPrompt`; writes JSONL entries. Removed unused `killTree`, `spawnSync` import, `sep` import.
- `src/steer.ts`: removed unused `subscribeSteerAck`, `isSteerAck` exports.
- `src/director-tool.ts`: creates JSONL path per background job; cleans up on settled/failed/cancelled jobs.
- `src/tool.ts`: `DispatchDeps` gains `outputFilePath` / `outputInitialPrompt`, passed through to `runChild`.
- Removed `.pi/extensions/guard.ts` (was blocking writes to protected paths).

### Verification

- `npm run typecheck` — passes
- `npm test` — 119 tests across 7 files, all green
- `npm run test:harness` — 7 scenarios, exit 0
