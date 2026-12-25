/**
 * tests/runner.test.ts — pure CLI-argument construction for child sessions.
 *
 * `buildArgs` is the single place where the child's flags are decided, so the
 * isolation guarantees (`isolated: true` → no tool that can cross the boundary)
 * are pinned here.
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArgs, runChild, type ChildClient } from "../src/runner.ts";
import { emptyBudget } from "../src/budget.ts";
import type { AgentConfig } from "../src/agents.ts";

function agent(extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "worker",
    description: "worker agent",
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: "/agents/worker.md",
    ...extra,
  };
}

/** Collect the values that follow every occurrence of `name` in `args`. */
function flagValues(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name) out.push(args[i + 1]!);
  }
  return out;
}

describe("buildArgs with isolated: true", () => {
  it("disables all tools and denies the tools that cross the isolation boundary", () => {
    const args = buildArgs(
      agent({ tools: ["read", "grep", "find", "ls", "bash"] }),
      undefined,
      undefined,
      false,
      false,
      true,
    );
    expect(args).toContain("-ne");
    expect(args).toContain("--no-tools");
    expect(flagValues(args, "--exclude-tools")).toEqual([
      "write,edit,bash,director,director-result",
    ]);
  });

  it("never passes the agent's tools list (no re-enable of bash/write)", () => {
    const args = buildArgs(
      agent({ tools: ["bash"] }),
      undefined,
      undefined,
      false,
      false,
      true,
    );
    expect(args).not.toContain("--tools");
  });

  it("merges agent disallowed tools into the isolation denylist in a single flag", () => {
    const args = buildArgs(
      agent({ tools: ["read", "bash"], disallowedTools: ["grep"] }),
      undefined,
      undefined,
      false,
      false,
      true,
    );
    // One occurrence only: a second --exclude-tools flag would win by CLI
    // last-flag-wins and drop the isolation guarantees.
    const values = flagValues(args, "--exclude-tools");
    expect(values).toHaveLength(1);
    expect(values[0]).toBe("write,edit,bash,director,director-result,grep");
  });
});

describe("buildArgs without isolation", () => {
  it("passes the agent's tools list and no isolation denylist", () => {
    const args = buildArgs(
      agent({ tools: ["read", "bash"] }),
      undefined,
      undefined,
      false,
      false,
      false,
    );
    expect(flagValues(args, "--tools")).toEqual(["read,bash"]);
    expect(flagValues(args, "--exclude-tools")).toEqual([]);
  });

  it("keeps the agent's disallowed tools as the only denylist", () => {
    const args = buildArgs(
      agent({ tools: ["read"], disallowedTools: ["bash"] }),
      undefined,
      undefined,
      false,
      false,
      false,
    );
    expect(flagValues(args, "--exclude-tools")).toEqual(["bash"]);
  });
});

// ---------------------------------------------------------------- runChild isolation plumbing

/** Minimal fake client that drives `runChild` to a settled "ok" outcome. */
function idleClient(): ChildClient {
  const listeners: Array<(event: unknown) => void> = [];
  const events = [
    { type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50, totalTokens: 150 } } },
  ];
  return {
    async start() {},
    async stop() {},
    onEvent(listener: (event: unknown) => void) {
      listeners.push(listener);
      return () => {};
    },
    getStderr: () => "",
    async prompt() {
      for (const event of events) for (const listener of listeners) listener(event);
    },
    async followUp() {},
    async abort() {},
    async waitForIdle() {},
    async getSessionStats() {
      return { sessionFile: "/sessions/child.jsonl", tokens: { total: 150 }, cost: 0 };
    },
    async getLastAssistantText() {
      return "done";
    },
    async switchSession() {},
  };
}

function readOutputEntries(path: string): Array<{ type?: string; cwd?: string }> {
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function runChildRequest(extra: Partial<Parameters<typeof runChild>[0]>): Parameters<typeof runChild>[0] {
  return {
    agent: agent(),
    task: "do the thing",
    cwd: "/project",
    callLimits: { maxTokens: 10_000 },
    sessionLimits: { maxTokens: 10_000 },
    counter: { state: emptyBudget() },
    client: idleClient(),
    ...extra,
  };
}

describe("runChild isolation plumbing", () => {
  it("records the caller-provided isolatedCwd in output entries and leaves the dir in place", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "pi-agent-director-iso-test-"));
    const outPath = join(isolatedDir, "job.output");
    try {
      const outcome = await runChild(
        runChildRequest({
          isolated: true,
          isolatedCwd: isolatedDir,
          outputFilePath: outPath,
          outputInitialPrompt: "the prompt",
        }),
      );
      expect(outcome.status).toBe("ok");
      const entries = readOutputEntries(outPath);
      expect(entries.length).toBeGreaterThan(1);
      // Every entry — initial prompt and usage events — carries the child's real cwd,
      // which is the isolation temp dir, not the parent's.
      for (const entry of entries) expect(entry.cwd).toBe(isolatedDir);
      // The dir is owned by the client's stop wrapper, not by this run: it survives.
      expect(existsSync(isolatedDir)).toBe(true);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  it("creates and removes its own temp dir when no isolatedCwd is provided (legacy callers)", async () => {
    const parent = mkdtempSync(join(tmpdir(), "pi-agent-director-legacy-"));
    const outPath = join(parent, "job.output");
    try {
      const outcome = await runChild(
        runChildRequest({
          isolated: true,
          outputFilePath: outPath,
          outputInitialPrompt: "the prompt",
        }),
      );
      expect(outcome.status).toBe("ok");
      const entries = readOutputEntries(outPath);
      const isolatedDir = entries[0]!.cwd!;
      expect(isolatedDir).toContain("pi-agent-director-iso-");
      expect(isolatedDir).not.toBe(parent);
      // The run owns this dir and cleans it up after the child stops.
      expect(existsSync(isolatedDir)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("uses the parent cwd for output entries when not isolated", async () => {
    const parent = mkdtempSync(join(tmpdir(), "pi-agent-director-cwd-"));
    const outPath = join(parent, "job.output");
    try {
      const outcome = await runChild(
        runChildRequest({
          cwd: parent,
          outputFilePath: outPath,
          outputInitialPrompt: "the prompt",
        }),
      );
      expect(outcome.status).toBe("ok");
      const entries = readOutputEntries(outPath);
      for (const entry of entries) expect(entry.cwd).toBe(parent);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------- empty child result

describe("runChild empty result", () => {
  /** Client whose last assistant message carries no text and no error. */
  function emptyClient(): ChildClient {
    const listeners: Array<(event: unknown) => void> = [];
    return {
      async start() {},
      async stop() {},
      onEvent(listener: (event: unknown) => void) {
        listeners.push(listener);
        return () => {};
      },
      getStderr: () => "",
      async prompt() {
        // No message_end event: the child produced nothing.
      },
      async followUp() {},
      async abort() {},
      async waitForIdle() {},
      async getSessionStats() {
        return { sessionFile: "/sessions/child.jsonl", tokens: { total: 0 } };
      },
      async getLastAssistantText() {
        return "";
      },
      async switchSession() {},
      async getMessages() {
        return [{ role: "assistant", content: [] }];
      },
    };
  }

  it("reports status error with the standard no-result body", async () => {
    const outcome = await runChild(
      runChildRequest({ client: emptyClient() }),
    );
    expect(outcome.status).toBe("error");
    expect(outcome.text).toContain("the child stopped without writing a result");
  });
});
