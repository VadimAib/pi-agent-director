/**
 * tests/consistency.test.ts — Fork T6: every agent/skill named in the agent_catalog
 * must pass through `planDirector` without error.
 *
 * Mirrors the brief pattern: the system prompt lists agents and skills by name, and
 * the model may reference any of them. This test asserts the catalog never names an
 * agent or skill that `planDirector` would reject.
 */

import { describe, expect, it } from "vitest";
import { planDirector } from "../src/tool.ts";
import { buildCatalog } from "../src/ui.ts";
import { discoverSkills } from "../src/skills.ts";
import type { AgentConfig } from "../src/agents.ts";
import type { Skill } from "@earendil-works/pi-coding-agent";

function makeAgent(name: string, extra: Record<string, unknown> = {}): AgentConfig {
  return {
    name,
    description: `${name} agent`,
    tools: [],
    model: undefined,
    thinking: undefined,
    promptMode: "replace",
    extensions: true,
    skills: true,
    disallowedTools: undefined,
    permissions: [],
    maxTokens: undefined,
    maxCostUsd: undefined,
    temperature: undefined,
    seed: undefined,
    systemPrompt: "",
    confinement: undefined,
    isolated: undefined,
    source: "project",
    filePath: `/agents/${name}.md`,
    ...extra,
  } as AgentConfig;
}

function makeSkill(name: string, description: string): Skill {
  return {
    name,
    description,
    disableModelInvocation: false,
  } as Skill;
}

describe("consistency (Fork T6)", () => {
  it("every agent in the catalog validates through planDirector", () => {
    const agents = [
      makeAgent("worker"),
      makeAgent("reviewer", { tools: ["read", "grep"] }),
      makeAgent("explorer", { tools: ["find", "ls", "grep"] }),
      makeAgent("coder", { tools: ["read", "edit", "bash"] }),
      makeAgent("tester", { tools: ["read", "bash"] }),
      makeAgent("security-auditor", { tools: ["read", "grep"] }),
    ];
    const skills: Skill[] = [];
    const catalog = buildCatalog(agents, skills);

    // The catalog must mention every agent name.
    for (const agent of agents) {
      expect(catalog).toContain(agent.name);
    }

    // Every agent name must validate through planDirector in single mode.
    for (const agent of agents) {
      const result = planDirector({ task: "do something", agent: agent.name }, "worker");
      if ("error" in result) {
        throw new Error(`agent ${agent.name} failed plan validation: ${result.error}`);
      }
      expect(result.plan.mode).toBe("single");
      expect(result.plan.steps[0]!.agent).toBe(agent.name);
    }
  });

  it("every skill in the catalog validates through planDirector", () => {
    const agents = [makeAgent("worker")];
    const skills = [
      makeSkill("code-review", "review code for issues"),
      makeSkill("test-writing", "write tests"),
      makeSkill("security-scan", "scan for vulnerabilities"),
    ];
    const catalog = buildCatalog(agents, skills);

    // The catalog must mention every skill name.
    for (const skill of skills) {
      expect(catalog).toContain(skill.name);
    }



    // Every skill name must validate through planDirector.
    for (const skill of skills) {
      const result = planDirector({ task: "do something", skills: [skill.name] }, "worker");
      if ("error" in result) {
        throw new Error(`skill ${skill.name} failed plan validation: ${result.error}`);
      }
      expect(result.plan.mode).toBe("single");
      expect(result.plan.skills).toContain(skill.name);
    }
  });

  it("catalog is non-empty when agents exist", () => {
    const agents = [makeAgent("worker")];
    const catalog = buildCatalog(agents, []);
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog).toContain("worker");
  });

  it("empty catalog returns empty string", () => {
    expect(buildCatalog([], [])).toBe("");
  });
});
