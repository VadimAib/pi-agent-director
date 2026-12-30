/**
 * runner.ts — the only module allowed to touch `RpcClient` or a child process.
 *
 * Everything here is about one child run: build the CLI arguments, spawn, prompt,
 * accumulate usage, stop on the budget, and come back with exact numbers. Nothing here
 * formats output or validates a mode.
 *
 * Sandbox wrapping and the permission-rules handoff are deferred to a later decision row;
 * this session's runner spawns an unsandboxed child and records the confinement level as
 * passthrough. A later row (D7+) adds `pi-confinement-core` wrapping here and only here.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { SandboxPolicy } from "pi-confinement-core";
import { writeInitialEntry, appendEntry } from "./output-file.ts";
import type { AgentConfig, ConfinementLevel, ThinkingLevel } from "./agents.ts";
import { emptyBudget, recordUsage, addUsage, type BudgetScope, type BudgetState, type UsageTotals } from "./budget.ts";
import type { BriefStatus } from "./result.ts";
import type { ConfinementLevelWithUnavailable } from "./confinement.ts";

export const RULES_ENV = "PI_AGENT_DIRECTOR_RULES";
export const RULES_FILE = "rules.json";
export const RULES_VERSION = 1;

/** Prefix for temp directories created by this extension. */
export const TEMP_DIR_PREFIX = "pi-agent-director-";

/**
 * Remove stale temporary directories left by crashed or killed child runs.
 * Safe to call on every extension load: only matches our own prefix and is
 * limited to the OS temp dir. Directories newer than `maxAgeMs` (default 24h)
 * are kept — they may belong to a still-running child.
 */
export function cleanupStaleTempDirs(maxAgeMs = 86_400_000): void {
  try {
    const base = tmpdir();
    for (const name of readdirSync(base)) {
      if (!name.startsWith(TEMP_DIR_PREFIX)) continue;
      const full = join(base, name);
      try {
        const stat = statSync(full);
        if (Date.now() - stat.mtimeMs > maxAgeMs) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // Unreadable dir: skip, don't block the extension load.
      }
    }
  } catch {
    // temp dir not readable: cleanup is best-effort, never block the host.
  }
}

export function looksLikePiEntry(path: string): boolean {
  return /(?:^|[\\/])pi-coding-agent[\\/]|pi-launcher\.(?:c|m)?js$/.test(path);
}

/** Detects whether the extension is running from a checkout (`pi -ne -e ./index.ts`)
 *  rather than an installed npm package. When true, child processes should be spawned
 *  with `-ne --extension <path>` to avoid conflicts with the installed copy. */
export function isCheckoutEntry(extensionPath: string = fileURLToPath(import.meta.url)): boolean {
  return !extensionPath.includes("node_modules") && extensionPath.endsWith(".ts");
}

export function resolveHostCliPath(
  argv1: string | undefined = process.argv[1],
  resolvePackage: () => string = () => import.meta.resolve("@earendil-works/pi-coding-agent"),
): string | undefined {
  try {
    const entry = fileURLToPath(resolvePackage());
    const root = dirname(dirname(entry));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (bin !== undefined) return join(root, bin);
  } catch {
    // The host is not a sibling dependency: fall through to the running entry.
  }
  if (argv1 !== undefined && existsSync(argv1) && looksLikePiEntry(argv1)) return argv1;
  return undefined;
}

export const WRAP_UP_MESSAGE =
  "Budget ceiling reached. Wrap up now: summarise what you have and stop. Do not start new work.";

export interface RulesFile {
  version: number;
  cwd: string;
  rules: any[];
  /** The parent job that spawned this child; the child publishes steer
   *  acknowledgements under this id so the parent can match them. */
  jobId?: string;
  /** Path to the file where the child persists iterate-until criterion
   *  expressions it receives mid-run, for the parent to read after the run. */
  criterionPath?: string;
}

export interface RulesHandoff {
  path: string;
  env: Record<string, string>;
  cleanup: () => void;
}

export function writeRulesFile(
  rules: readonly any[],
  cwd: string,
  jobId?: string,
): RulesHandoff {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-director-"));
  const path = join(dir, RULES_FILE);
  const criterionPath = join(dir, "criterion.json");
  const file: RulesFile = {
    version: RULES_VERSION,
    cwd,
    rules: [...rules],
    ...(jobId === undefined ? {} : { jobId }),
    ...(jobId === undefined ? {} : { criterionPath }),
  };
  writeFileSync(path, JSON.stringify(file), "utf-8");
  return {
    path,
    env: { [RULES_ENV]: path },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Read the rules file left behind by the parent for a child process. Returns undefined
 *  when the env var is not set (parent role). Throws on a corrupt or unreadable file
 *  — a child must not silently run with no rules. */
export function readRulesFile(rulesPath: string | undefined): { file: RulesFile } | { error: string } | undefined {
  if (rulesPath === undefined) return undefined;
  let content: string;
  try {
    content = readFileSync(rulesPath, "utf-8");
  } catch (error) {
    return { error: `cannot read rules file ${rulesPath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let file: RulesFile;
  try {
    file = JSON.parse(content) as RulesFile;
  } catch (error) {
    return { error: `rules file is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (file.version !== RULES_VERSION) {
    return { error: `rules file version ${file.version} is not supported (expected ${RULES_VERSION})` };
  }
  return { file };
}

/**
 * Wrap a spawn request under the sandbox policy, returning the `argv` and `env` that
 * `RpcClient` should use. At level `"none"` (the default, no `.pi/sandbox.json`) returns
 * `undefined` — no wrap, no runtime dependency on `pi-confinement-core`.
 *
 * `confinementLevel`, when provided, is the level reported by the pi-confinement Pi
 * extension. `"unavailable"` fails closed: the function throws instead of falling back
 * to an unsandboxed spawn. Any other level is reported through to the caller and used
 * as the `describe` field when pi-confinement-core cannot be probed directly.
 *
 * The logical chain:
 *   1. `wrapWithSandboxArgv(...)` loads the policy and calls `wrapSpawn`, which is
 *      fail-closed: a failed probe throws, never falls back to running unsandboxed.
 *   2. `cliPath: argv[0]`, `args: argv.slice(1)`, `env` are passed to `RpcClient`.
 *   3. `describe` ("none" | "policy" | "srt (fs+net)") names the isolation level and goes
 *      into the wake message.
 *
 * `pi-confinement-core` is loaded dynamically and is optional: when it is not installed,
 * the function degrades to passthrough instead of crashing the extension.
 */
export async function wrapWithSandboxArgv(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  confinementLevel?: ConfinementLevelWithUnavailable,
): Promise<{ argv: string[]; env: Record<string, string>; describe: string } | undefined> {
  // Fail closed: pi-confinement says sandboxing is unavailable. Never fall back to
  // an unsandboxed spawn — a headless child has no one to ask.
  if (confinementLevel === "unavailable") {
    throw new Error("confinement unavailable: pi-confinement refused sandboxing");
  }

  let policy: { level: ConfinementLevel };
  try {
    const mod = (await import("pi-confinement-core")) as unknown as {
      loadPolicy: (cwd?: string) => Promise<{ level: ConfinementLevel }>;
    };
    policy = await mod.loadPolicy(cwd);
  } catch {
    // pi-confinement-core is not installed: no sandbox available. Degrade to passthrough.
    return undefined;
  }
  if (policy.level === "none") return undefined;

  const { wrapSpawn } = await import("pi-confinement-core");
  const wrapped = await wrapSpawn({ command, args, cwd, env }, policy as unknown as SandboxPolicy);
  return {
    argv: [wrapped.command, ...wrapped.args],
    env: wrapped.env,
    describe: wrapped.describe,
  };
}

/** Kill a process tree: the wrapper and every descendant (used for sandboxed children). */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Nothing else to try on Windows.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

export interface ChildClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: unknown) => void): () => void;
  getStderr(): string;
  prompt(message: string): Promise<unknown>;
  followUp(message: string): Promise<unknown>;
  abort(): Promise<void>;
  waitForIdle(timeout?: number): Promise<void>;
  getSessionStats(): Promise<ChildStats>;
  getLastAssistantText(): Promise<string | null>;
  getMessages?(): Promise<unknown[]>;
  switchSession(path: string): Promise<unknown>;
}

export interface ChildStats {
  sessionFile?: string;
  tokens?: { total?: number };
  cost?: number;
  contextUsage?: { percent?: number | null } | null;
}

/** Extract the parent session's physical model so a child can inherit it (step > call > agent > parent). */
export function inheritedModel(ctx: { model?: { provider: string; id: string } | undefined }): { provider: string; model: string } | undefined {
  if (ctx.model === undefined) return undefined;
  return { provider: ctx.model.provider, model: ctx.model.id };
}

export function splitModel(model: string): { provider: string; model: string } {
  const slash = model.indexOf("/");
  if (slash <= 0) return { provider: "", model };
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

export interface ParentDefaults {
  model?: { provider: string; model: string };
  thinking?: ThinkingLevel;
}

export function resolveChildModel(
  agent: AgentConfig,
  parent: ParentDefaults,
  override?: string,
): { provider: string; model: string } | undefined {
  if (override !== undefined) return splitModel(override);
  if (parent.model !== undefined) return parent.model;
  if (agent.model !== undefined) return splitModel(agent.model);
  return undefined;
}

export function resolveChildThinking(
  agent: AgentConfig,
  parent: ParentDefaults,
): ThinkingLevel | undefined {
  return agent.thinking ?? parent.thinking;
}

export function buildArgs(
  agent: AgentConfig,
  extensionPath?: string,
  thinking: ThinkingLevel | undefined = agent.thinking,
  noExtensions = false,
  noSkills = false,
  isolated = false,
  noContextFiles = false,
): string[] {
  const args: string[] = [];
  if (agent.extensions === false || noExtensions || isolated) args.push("-ne");
  if (noSkills) args.push("--no-skills");
  if (extensionPath !== undefined) args.push("--extension", extensionPath);
  if (thinking !== undefined) args.push("--thinking", thinking);
  const excludedTools: string[] = [];
  if (isolated) {
    args.push("--no-tools");
    // Belt-and-braces: if the host re-enables any tools (e.g. global agent discovery
    // inside the child session overrides --no-tools), the denylist below still
    // removes every tool that can cross the isolation boundary:
    //   write/edit       create or modify files outside the temp directory
    //   bash             run arbitrary shell commands
    //   director*        spawn non-isolated grandchildren (privilege escalation)
    // Without pi-confinement-core there is no path-based sandbox, so dropping these
    // tools is the only enforceable isolation.
    excludedTools.push("write", "edit", "bash", "director", "director-result");
  } else if (agent.tools !== undefined) {
    if (agent.tools.length === 0) args.push("--no-tools");
    else args.push("--tools", agent.tools.join(","));
  }
  if (agent.disallowedTools !== undefined && agent.disallowedTools.length > 0) {
    // Merge with the isolation denylist instead of emitting a second
    // `--exclude-tools` flag: the last occurrence of a repeated CLI flag wins,
    // so a separate push would silently drop the isolation guarantees.
    excludedTools.push(...agent.disallowedTools);
  }
  if (excludedTools.length > 0) {
    args.push("--exclude-tools", excludedTools.join(","));
  }
  if (agent.systemPrompt !== "") {
    const flag = agent.promptMode === "append" ? "--append-system-prompt" : "--system-prompt";
    args.push(flag, agent.systemPrompt);
  }
  if (noContextFiles) args.push("--no-context-files");
  return args;
}

export function childEnv(parentEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (key.startsWith("PI_")) out[key] = value;
  }
  return out;
}

export async function createClient(
  agent: AgentConfig,
  cwd: string,
  parent: ParentDefaults = {},
  extensionPath?: string,
  modelOverride?: string,
  noSkills = false,
  confinementLevel?: ConfinementLevelWithUnavailable,
  isolated = false,
  jobId?: string,
  noContextFiles = false,
): Promise<{ client: ChildClient; confinementLevel?: string; isolatedCwd?: string }> {
  // Isolated run: the child works in a fresh temporary directory instead of the
  // parent's working directory, so it cannot touch the parent's files. The dir is
  // created before the client is constructed (the spawn cwd is fixed at that point)
  // and removed when the client stops. It is returned as `isolatedCwd` so `runChild`
  // can record it in output-file entries instead of creating a second, unused dir.
  let isolatedDir: string | undefined;
  if (isolated) isolatedDir = mkdtempSync(join(tmpdir(), "pi-agent-director-iso-"));
  const childCwd = isolatedDir ?? cwd;

  const handoff = writeRulesFile(agent.permissions ?? [], childCwd, jobId);
  const cliPath = resolveHostCliPath();
  const model = resolveChildModel(agent, parent, modelOverride);
  const thinking = resolveChildThinking(agent, parent);
  const env: Record<string, string> = {
    ...childEnv(process.env as Record<string, string>),
    ...handoff.env,
  };
  if (agent.temperature !== undefined) env.PI_AGENT_DIRECTOR_TEMPERATURE = String(agent.temperature);
  if (agent.seed !== undefined) env.PI_AGENT_DIRECTOR_SEED = String(agent.seed);

  // Build the CLI arguments, then wrap them under the sandbox policy. The wrap returns
  // the argv/env that RpcClient should use, plus a `describe` naming the isolation level.
  //
  // The sandbox policy is resolved from the PARENT cwd, not the isolated temp dir: the
  // user's `.pi/sandbox.json` (confinement policy) lives in the project, and a fresh
  // temp dir would resolve to "none" and silently disable a configured sandbox. The
  // RpcClient below still spawns the child in `childCwd`, so the child runs sandboxed
  // in its isolation dir.
  const args = buildArgs(agent, extensionPath, thinking, isCheckoutEntry(extensionPath) || isolated, noSkills, isolated, noContextFiles);
  const wrapped =
    cliPath === undefined ? undefined : await wrapWithSandboxArgv(cliPath, args, cwd, env, confinementLevel);
  const wrappedLevel = wrapped?.describe;
  const finalCliPath = wrapped?.argv[0] ?? cliPath;
  const finalArgs = wrapped?.argv.slice(1) ?? args;
  const finalEnv = wrapped?.env ?? env;

  const client = new RpcClient({
    cwd: childCwd,
    env: finalEnv,
    ...(finalCliPath === undefined ? {} : { cliPath: finalCliPath }),
    ...(model === undefined ? {} : model),
    args: finalArgs,
  });

  const stop = client.stop.bind(client);
  client.stop = async () => {
    try {
      await stop();
    } finally {
      handoff.cleanup();
      // Remove the isolation temp dir when the child stops. Idempotent: `runChild`
      // may also clean up a dir it created itself, but never one created here.
      if (isolatedDir !== undefined) {
        try {
          rmSync(isolatedDir, { recursive: true, force: true });
        } catch {
          // A leftover temp dir must not mask the child's stop.
        }
      }
    }
  };

  return {
    client: client as unknown as ChildClient,
    ...(wrappedLevel === undefined ? {} : { confinementLevel: wrappedLevel }),
    ...(isolatedDir === undefined ? {} : { isolatedCwd: isolatedDir }),
  };
}

export function composePrompt(
  task: string,
  pointers: readonly string[],
  context?: string,
): string {
  const parts: string[] = [];
  if (context !== undefined && context.trim() !== "") parts.push(context);
  if (pointers.length > 0) parts.push(pointers.join("\n"));
  parts.push(task);
  return parts.join("\n\n");
}

export function assistantUsage(event: unknown): UsageTotals | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const record = event as { type?: unknown; message?: unknown };
  if (record.type !== "message_end") return undefined;
  const message = record.message;
  if (typeof message !== "object" || message === null) return undefined;
  const fields = message as { role?: unknown; usage?: unknown };
  if (fields.role !== "assistant") return undefined;
  if (typeof fields.usage !== "object" || fields.usage === null) return undefined;
  return fields.usage as UsageTotals;
}

export function lastAssistantMessage(
  messages: readonly unknown[] | undefined,
): { stopReason?: unknown; errorMessage?: unknown; content?: unknown } | undefined {
  if (messages === undefined) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (typeof message !== "object" || message === null) continue;
    const record = message as {
      role?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
      content?: unknown;
    };
    if (record.role !== "assistant") continue;
    return record;
  }
  return undefined;
}

export function assistantHasText(
  message: { content?: unknown } | undefined,
): boolean | undefined {
  if (message === undefined) return undefined;
  const content = message.content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string" && record.text.trim() !== "") {
      return true;
    }
  }
  return false;
}

export function noResultBody(text: string): string {
  const head = "the child stopped without writing a result: its last message carried no text";
  return text.trim() === "" ? head : `${head}; the text below is from an earlier turn\n\n${text}`;
}

export function compactionUsage(event: unknown): UsageTotals | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const record = event as { type?: unknown; result?: unknown; aborted?: unknown };
  if (record.type !== "compaction_end" || record.aborted === true) return undefined;
  const result = record.result;
  if (typeof result !== "object" || result === null) return undefined;
  const usage = (result as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  return usage as UsageTotals;
}

export const IDLE_WAIT_MAX_MS = 2_147_483_647;

export type WaitOutcome = "settled" | "timeout" | "cancelled";

async function waitForSettle(
  promise: Promise<unknown>,
  ms: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WaitOutcome> {
  if (signal?.aborted === true) return "cancelled";

  const racers: Array<Promise<WaitOutcome>> = [promise.then(() => "settled" as const)];
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (ms !== undefined) {
    racers.push(
      new Promise<WaitOutcome>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    );
  }
  let onAbort: (() => void) | undefined;
  if (signal !== undefined) {
    racers.push(
      new Promise<WaitOutcome>((resolve) => {
        onAbort = () => resolve("cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  try {
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

export interface RunRequest {
  agent: AgentConfig;
  task: string;
  cwd: string;
  callLimits: BudgetScope;
  sessionLimits: BudgetScope;
  counter: SessionCounter;
  timeoutMs?: number;
  signal?: AbortSignal;
  resume?: string;
  context?: string;
  model?: string;
  confinementLevel?: string;
  isolated?: boolean;
  /** The temp directory an isolated client was spawned in (created by `createClient`).
   *  When set, `runChild` records it in output-file entries instead of creating its
   *  own directory; the dir's lifecycle is owned by the client's stop wrapper. */
  isolatedCwd?: string;
  client: ChildClient;
  skillPointers?: readonly string[];
  onUsage?: (usage: UsageTotals) => void;
  /** Called once the child client is created, so the parent can capture it for
   *  cross-process steer delivery (cancel via abort, newTask via followUp). */
  clientReady?: (client: ChildClient) => void;
  /** Path to a JSONL output file. When set, runChild writes the initial prompt
   *  and appends a JSONL entry for every usage-bearing event. */
  outputFilePath?: string;
  /** The initial user prompt text, written as the first JSONL entry. */
  outputInitialPrompt?: string;
  /** Called when a `compaction_end` event is received from the child, with the
   *  recovered usage totals. */
  onCompaction?: (usage: UsageTotals) => void;
  /** The job id for this run; handed to `createClient` so the rules file names it
   *  and the child's steer acknowledgements carry it. */
  jobId?: string;
}

export interface SessionCounter {
  state: BudgetState;
  reserved?: number;
}

export interface RunOutcome {
  status: BriefStatus;
  text: string;
  durationMs?: number;
  tokens: number;
  cost: number | undefined;
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  confinementLevel?: string;
  /** True when the child ran in an isolated temporary directory (not the parent's cwd). */
  isolated?: boolean;
  stderr: string;
  budgetReason?: string;
  stopReason?: string;
  usage?: UsageTotals;
  /** Path to the JSONL output file, when one was configured. */
  outputFilePath?: string;
}

const SEVERITY = { ok: 0, "wrap-up": 1, abort: 2 } as const;

function worse(
  a: "ok" | "wrap-up" | "abort",
  b: "ok" | "wrap-up" | "abort",
): "ok" | "wrap-up" | "abort" {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

export async function runChild(request: RunRequest): Promise<RunOutcome> {
  const { client, callLimits, sessionLimits, counter } = request;
  request.clientReady?.(client);
  const startedAt = Date.now();
  let call = emptyBudget();
  let budgetVerdict = "ok";
  let budgetReason: string | undefined;
  let wrappedUp = false;
  let aborted = false;
  let childUsage: UsageTotals | undefined;

  // Isolated run: the child works in a temporary directory instead of the parent's cwd,
  // so it cannot accidentally modify files in the parent session's working directory.
  // `createClient` creates that directory (the spawn cwd is fixed when the client is
  // built) and hands it back via `isolatedCwd`; only callers without that handoff
  // (harness fakes) still create their own dir here and own its cleanup.
  let isolatedDir: string | undefined;
  let ownsIsolatedDir = false;
  let effectiveCwd = request.cwd;
  if (request.isolatedCwd !== undefined) {
    isolatedDir = request.isolatedCwd;
    effectiveCwd = request.isolatedCwd;
  } else if (request.isolated) {
    isolatedDir = mkdtempSync(join(tmpdir(), "pi-agent-director-iso-"));
    ownsIsolatedDir = true;
    effectiveCwd = isolatedDir;
  }

  // Output file: write the initial user prompt entry when a path is configured.
  if (request.outputFilePath !== undefined && request.outputInitialPrompt !== undefined) {
    writeInitialEntry(
      request.outputFilePath,
      request.outputFilePath,
      request.outputInitialPrompt,
      effectiveCwd,
    );
  }

  const unsubscribe = client.onEvent((event) => {
    const usage = assistantUsage(event) ?? compactionUsage(event);
    if (usage === undefined) return;
    childUsage = addUsage(childUsage, usage);
    request.onUsage?.(usage);

    // Compaction: notify the parent so it can emit a lifecycle event.
    if (
      typeof event === "object" &&
      event !== null &&
      (event as { type?: string }).type === "compaction_end"
    ) {
      request.onCompaction?.(usage);
    }

    // Output file: append a JSONL entry for every usage-bearing event.
    if (request.outputFilePath !== undefined) {
      const record = event as { type?: string };
      appendEntry(request.outputFilePath, {
        isSidechain: true,
        type: record.type === "compaction_end" ? "toolResult" : "assistant",
        message: event,
        timestamp: new Date().toISOString(),
        cwd: effectiveCwd,
      });
    }

    const callResult = recordUsage(call, usage, callLimits);
    call = callResult.state;
    const sessionResult = recordUsage(counter.state, usage, sessionLimits);
    counter.state = sessionResult.state;

    const verdict = worse(callResult.verdict, sessionResult.verdict);
    if (verdict === "ok") return;
    budgetVerdict = verdict;
    budgetReason = callResult.verdict === verdict ? callResult.reason : sessionResult.reason;

    if (verdict === "wrap-up" && !wrappedUp) {
      wrappedUp = true;
      void client.followUp(WRAP_UP_MESSAGE);
    }
    if (verdict === "abort" && !aborted) {
      aborted = true;
      void client.abort();
    }
  });

  let timedOut = false;
  let cancelled = false;
  let text = "";
  let stats: ChildStats | undefined;
  let stderr = "";
  let failure: string | undefined;
  let modelError: string | undefined;
  let lastHadNoText = false;

  try {
    if (request.signal?.aborted === true) {
      cancelled = true;
    } else {
      await client.start();
      if (request.resume !== undefined) await client.switchSession(request.resume);
      await client.prompt(composePrompt(request.task, request.skillPointers ?? [], request.context));
      const settled = await waitForSettle(
        client.waitForIdle(IDLE_WAIT_MAX_MS),
        request.timeoutMs,
        request.signal,
      );
      if (settled === "timeout") {
        timedOut = true;
        await client.abort();
      } else if (settled === "cancelled") {
        cancelled = true;
        await client.abort();
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    stderr = client.getStderr();
    unsubscribe();
    try {
      stats = await client.getSessionStats();
    } catch {
      // The child never started, or is already gone.
    }
    try {
      text = (await client.getLastAssistantText()) ?? "";
    } catch {
      // Same.
    }
    try {
      const messages = await client.getMessages?.();
      const last = lastAssistantMessage(messages);
      if (last?.stopReason === "error") {
        modelError =
          typeof last.errorMessage === "string" && last.errorMessage !== ""
            ? last.errorMessage
            : "the model returned an error";
      } else {
        lastHadNoText = assistantHasText(last) === false;
      }
    } catch {
      // The client does not expose messages, or is already gone.
    }
    try {
      await client.stop();
    } catch {
      // The child is already gone; a stop failure must not mask the real outcome.
    }
    // Clean up the isolated temporary directory after the child stops — only the dir
    // this run created; a `createClient`-created dir is removed by the stop wrapper.
    if (isolatedDir !== undefined && ownsIsolatedDir) {
      try {
        rmSync(isolatedDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; a leftover temp dir must not mask the outcome.
      }
    }
  }

  const noResult =
    lastHadNoText && !cancelled && !timedOut && budgetVerdict !== "abort"
      ? noResultBody(text)
      : undefined;

  const status: BriefStatus = failure !== undefined
    ? "error"
    : cancelled
      ? "aborted"
      : timedOut
        ? "timeout"
        : budgetVerdict === "abort"
          ? "aborted"
          : modelError !== undefined || noResult !== undefined
            ? "error"
            : "ok";

  const body = failure ?? modelError ?? noResult ?? text;
  const outcome: RunOutcome = {
    status,
    text: cancelled && body === "" ? "stopped by the caller before the agent finished" : body,
    durationMs: Date.now() - startedAt,
    tokens: call.tokens,
    cost: call.cost,
    contextPercent: stats?.contextUsage?.percent ?? undefined,
    sessionFile: stats?.sessionFile,
    confinementLevel: request.confinementLevel,
    ...(isolatedDir === undefined ? {} : { isolated: true }),
    stderr,
    ...(request.outputFilePath === undefined ? {} : { outputFilePath: request.outputFilePath }),
  };
  if (budgetReason !== undefined) outcome.budgetReason = budgetReason;
  if (cancelled) outcome.stopReason = "stopped by the caller";
  if (childUsage !== undefined) outcome.usage = childUsage;
  return outcome;
}
