/**
 * tests/agents.test.ts — agent discovery across the three sources: package (shipped),
 * global (`getAgentDir()`), and project (`.pi/agents`). Asserts what this checkout
 * actually contains: `scout` is not shipped with the package; `searcher` is.
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgents, loadShippedAgents } from "../src/agents.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

function projectDir(agents: Record<string, string>): string {
  const dir = join(tmpdir(), `pi-agent-director-agent-test-${Math.random().toString(36).slice(2, 8)}`);
  const agentDir = join(dir, ".pi", "agents");
  mkdirSync(agentDir, { recursive: true });
  for (const [name, body] of Object.entries(agents)) {
    writeFileSync(join(agentDir, `${name}.md`), body, "utf-8");
  }
  return dir;
}

function agentFile(name: string, extra = ""): string {
  return `---
name: ${name}
description: ${name} agent
tools: ["read"]
prompt_mode: replace
extensions: true
skills: []
---

${extra}
`;
}

describe("discoverAgents", () => {
  it("finds project agents under <cwd>/.pi/agents", () => {
    const dir = projectDir({ alpha: agentFile("alpha") });
    try {
      const { agents } = discoverAgents(dir, getAgentDir());
      const names = agents.map((a) => a.name);
      expect(names).toContain("alpha");
      expect(agents.find((a) => a.name === "alpha")!.source).toBe("project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not find scout in this checkout", () => {
    const dir = projectDir({});
    try {
      const { agents } = discoverAgents(dir, getAgentDir());
      const names = agents.map((a) => a.name);
      expect(names).not.toContain("scout");
      // searcher may exist in the global agent dir of this machine; what matters
      // is that no project agent named scout is picked up.
      const projectSearcher = agents.find((a) => a.name === "scout" && a.source === "project");
      expect(projectSearcher).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadShippedAgents returns the package's own agents from src/agents", () => {
    const agents = loadShippedAgents();
    // src/agents now holds shipped .md agent frontmatter files.
    const names = agents.map((a) => a.name).sort();
    expect(names).toEqual(["coder", "explorer", "reviewer", "searcher", "security-auditor", "tester", "worker"]);
    for (const agent of agents) {
      expect(agent.source).toBe("package");
      expect(agent.systemPrompt).toBeTruthy();
    }
  });
});
