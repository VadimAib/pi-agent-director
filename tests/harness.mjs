#!/usr/bin/env node
/**
 * tests/harness.mjs — headless dispatch scenarios against a fake `RpcClient`.
 *
 * The scenarios below exercise the `director` tool's dispatch path: plan validation,
 * child spawn, background/foreground split, steer, cancel, and budget exhaustion.
 * This is the house pattern: no test framework, no timers without work, one process,
 * a results table, and a non-zero exit on the first failure.
 *
 * Run with `npm run test:harness`.
 */

import { planDirector, executePlan, MAX_CONCURRENT, MAX_STEPS, normalizeToolArgs } from "../src/tool.ts";
import { runChild } from "../src/runner.ts";

// ---------------------------------------------------------------- fake RpcClient

function messageEnd(input, output, cost) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + output,
        ...(cost === undefined ? {} : { cost: { total: cost, totalFromProvider: true } }),
      },
    },
  };
}

/**
 * A fake child. `state` is the observable side: what was prompted, what was followed up,
 * how often it was aborted, and how many were in flight at once.
 */
function fakeClient(options = {}) {
  const {
    events = [],
    text = "digest",
    sessionFile = "/sessions/child.jsonl",
    hang = false,
    failStart = false,
    delayMs = 0,
    onPrompt,
    tracker = { inFlight: 0, peak: 0 },
  } = options;

  const listeners = [];
  const state = {
    prompts: [],
    followUps: [],
    aborts: 0,
    starts: 0,
    stops: 0,
    switches: [],
    idleTimeouts: [],
  };

  const client = {
    async start() {
      state.starts += 1;
      tracker.inFlight += 1;
      tracker.peak = Math.max(tracker.peak, tracker.inFlight);
      if (failStart) throw new Error("spawn failed");
    },
    async stop() {
      state.stops += 1;
      tracker.inFlight -= 1;
    },
    onEvent(listener) {
      listeners.push(listener);
      return () => {};
    },
    getStderr: () => "",
    async prompt(message) {
      state.prompts.push(message);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (const event of events) for (const listener of listeners) listener(event);
      if (onPrompt !== undefined) onPrompt(message);
    },
    async followUp(message) {
      state.followUps.push(message);
    },
    async abort() {
      state.aborts += 1;
    },
    async waitForIdle(timeout = 60000) {
      state.idleTimeouts.push(timeout);
      if (!hang) return;
      if (timeout < 2_147_483_647) {
        throw new Error("Timeout waiting for agent to become idle. Stderr: ");
      }
      return new Promise(() => {});
    },
    async getSessionStats() {
      return { sessionFile, tokens: { total: 0 }, cost: 0, contextUsage: { percent: 10 } };
    },
    async getLastAssistantText() {
      return text;
    },
    async switchSession(path) {
      state.switches.push(path);
    },
  };

  return { client, state };
}

function agent(name, extra = {}) {
  return {
    name,
    description: `${name} agent`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: `/agents/${name}.md`,
    ...extra,
  };
}

/** Build dispatch deps. `clients` is a queue of fakes, one per step. */
function deps({
  agents = [agent("worker")],
  clients = [],
  sessionLimits = { maxTokens: 1_000_000 },
  skillPointers = () => [],
  maxConcurrent,
  signal,
  runChildOverride,
  sessionCounter,
} = {}) {
  let index = 0;
  return {
    cwd: "/project",
    sessionLimits,
    ...(sessionCounter === undefined ? {} : { sessionCounter }),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    ...(signal === undefined ? {} : { signal }),
    resolveAgent: (name) => agents.find((entry) => entry.name === name),
    skillPointers,
    createClient: (_agent, _model) => {
      const next = clients[index] ?? fakeClient();
      index += 1;
      return { client: next.client };
    },
    runChild: runChildOverride ?? runChild,
    now: () => 0,
  };
}

// ---------------------------------------------------------------- assertions

class Failure extends Error {}

function assert(condition, message) {
  if (!condition) throw new Failure(message);
}

function equal(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Failure(`${what}: expected ${e}, got ${a}`);
}

function includes(haystack, needle, what) {
  if (typeof haystack !== "string" || !haystack.includes(needle)) {
    throw new Failure(`${what}: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(haystack)}`);
  }
}

// ---------------------------------------------------------------- scenarios

const scenarios = [];
function scenario(name, run) {
  scenarios.push({ name, run });
}

scenario("single", async () => {
  const { client, state } = fakeClient({ events: [messageEnd(100, 50, 0.01)], text: "one digest" });
  const planned = planDirector({ agent: "worker", task: "do one thing" });
  assert("plan" in planned, "planDirector rejected a valid single call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes.length, 1, "outcome count");
  equal(result.outcomes[0].status, "ok", "status");
  equal(result.outcomes[0].text, "one digest", "text");
  equal(result.outcomes[0].tokens, 150, "tokens");
  assert(typeof result.outcomes[0].durationMs === "number", "durationMs is a number (Q107)");
  equal(state.prompts, ["do one thing"], "prompt");
  equal(state.starts, 1, "starts");
  equal(state.stops, 1, "stops");
});

scenario("parallel", async () => {
  const clients = [0, 1, 2].map((n) => fakeClient({ text: `digest ${n}` }));
  const planned = planDirector({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] });
  assert("plan" in planned, "planDirector rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.map((o) => o.text), ["digest 0", "digest 1", "digest 2"], "order");
  equal(clients.map((c) => c.state.starts), [1, 1, 1], "each child started once");
});

scenario("chain", async () => {
  const clients = [fakeClient({ text: "step one output" }), fakeClient({ text: "step two output" })];
  const planned = planDirector({ chain: [{ task: "first" }, { task: "second" }] });
  assert("plan" in planned, "planDirector rejected a valid chain call");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.length, 2, "outcome count");
  includes(clients[1].state.prompts[0], "step one output", "second step sees the first output");
  includes(clients[1].state.prompts[0], "second", "second step keeps its own task");
});

scenario("steer returns jobControl (no child spawned)", async () => {
  const planned = planDirector({ steer: { jobId: "director-7", task: "new task mid-run" } });
  assert("plan" in planned, "planDirector rejected a valid steer call");
  equal(planned.plan.mode, "steer", "mode is steer");

  const result = await executePlan(planned.plan, deps({}));
  equal(result.jobControl.kind, "steer", "jobControl kind");
  equal(result.jobControl.jobId, "director-7", "jobControl jobId");
  equal(result.jobControl.task, "new task mid-run", "jobControl task");
  equal(result.outcomes.length, 0, "no outcomes for steer");
});

scenario("cancel returns jobControl (no child spawned)", async () => {
  const planned = planDirector({ cancel: { jobId: "director-3" } });
  assert("plan" in planned, "planDirector rejected a valid cancel call");
  equal(planned.plan.mode, "cancel", "mode is cancel");

  const result = await executePlan(planned.plan, deps({}));
  equal(result.jobControl.kind, "cancel", "jobControl kind");
  equal(result.jobControl.jobId, "director-3", "jobControl jobId");
  equal(result.outcomes.length, 0, "no outcomes for cancel");
});

scenario("budget exhaustion", async () => {
  // The session ceiling is above the child fixed cost (2 500), so the step starts;
  // the child then overshoots it, wraps up once and aborts on the grace turn (Q70).
  const { client, state } = fakeClient({
    events: [messageEnd(1000, 1000), messageEnd(1000, 1000), messageEnd(1000, 1000)],
  });
  const planned = planDirector({ task: "spend it all" });
  assert("plan" in planned, "planDirector rejected a valid call");

  const result = await executePlan(
    planned.plan,
    deps({ clients: [{ client, state }], sessionLimits: { maxTokens: 3000 } }),
  );
  equal(result.outcomes[0].status, "aborted", "status");
  equal(state.followUps.length, 1, "one wrap-up");
  equal(state.aborts, 1, "aborted once");
  assert(result.outcomes[0].tokens > 3000, "the child recorded the overshoot");
});

scenario("unlimited by default (Q84)", async () => {
  // No ceiling anywhere: the child runs to completion and the outcome carries Infinity.
  const { client, state } = fakeClient({
    events: [messageEnd(10_000_000, 10_000_000), messageEnd(10_000_000, 10_000_000)],
    text: "a huge digest",
  });
  const planned = planDirector({ task: "review the whole project" });
  assert("plan" in planned, "planDirector rejected a valid call");

  const result = await executePlan(
    planned.plan,
    deps({
      clients: [{ client, state }],
      sessionLimits: { maxTokens: Number.POSITIVE_INFINITY },
    }),
  );
  equal(result.outcomes[0].status, "ok", "status");
  equal(result.outcomes[0].maxTokens, Number.POSITIVE_INFINITY, "no ceiling");
  equal(result.outcomes[0].sessionRemaining, undefined, "no headroom figure without a session ceiling");
  equal(state.followUps.length, 0, "no wrap-up");
  equal(state.aborts, 0, "no abort");
});

// ---------------------------------------------------------------- runner

const results = [];
let failed = 0;

for (const { name, run } of scenarios) {
  try {
    await run();
    results.push({ name, ok: true, detail: "" });
  } catch (error) {
    failed += 1;
    const detail = error instanceof Failure ? error.message : `${error?.name ?? "Error"}: ${error?.message ?? error}`;
    results.push({ name, ok: false, detail });
  }
}

console.log("\n--- Results ---");
for (const { name, ok, detail } of results) {
  console.log(`${ok ? "  PASS" : "  FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed`);

if (failed > 0) process.exit(1);
