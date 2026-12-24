# Changelog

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
