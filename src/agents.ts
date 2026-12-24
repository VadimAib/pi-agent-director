/**
 * agents.ts — Agent discovery, frontmatter parsing, validation.
 *
 * Pure: the only I/O is reading the agent directories. No process, no clock, no
 * network. Every list is sorted by name so the prompt never depends on the order the
 * filesystem happens to return.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parsePermissionRules, type PermissionRule } from "./permissions.ts";

const PACKAGE_AGENTS_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "agents");

export type { PermissionEffect, PermissionRule } from "./permissions.ts";

export type PromptMode = "replace" | "append";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ConfinementLevel = "none" | "policy" | "kernel";

export type InheritField = true | string[] | false;

export interface AgentConfig {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  promptMode: PromptMode;
  extensions: boolean;
  skills: InheritField;
  disallowedTools?: string[];
  permissions?: PermissionRule[];
  maxTokens?: number;
  maxCostUsd?: number;
  temperature?: number;
  seed?: number;
  systemPrompt: string;
  confinement?: ConfinementLevel;
  isolated?: boolean;
  source: "project" | "global" | "package";
  filePath: string;
}

export interface AgentDiagnostic {
  filePath: string;
  message: string;
}

export interface DiscoveryResult {
  agents: AgentConfig[];
  diagnostics: AgentDiagnostic[];
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "tools",
  "model",
  "thinking",
  "prompt_mode",
  "extensions",
  "skills",
  "disallowed_tools",
  "permissions",
  "max_tokens",
  "max_cost_usd",
  "temperature",
  "seed",
  "confinement",
  "isolated",
]);

const REJECTED_FIELDS: Record<string, string> = {
  max_turns: '"max_turns" is not supported in v1; the token and cost ceilings replace the turn limit',
  inherit_context: '"inherit_context" is not supported in v1',
};

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function list(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
  if (raw === undefined) return undefined;
  const items = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "" && item !== "none");
  return items;
}

function int(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined;
}

function num(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

function inherit(value: unknown): InheritField {
  if (value === undefined || value === null || value === true) return true;
  if (value === false) return false;
  const items = list(value);
  return items && items.length > 0 ? items : false;
}

function extensionsField(value: unknown): boolean | { error: string } {
  if (value === undefined || value === null || value === true) return true;
  if (value === false) return false;
  return { error: '"extensions" must be true or false; a list is not supported in v1' };
}

export function parseAgentFile(
  filePath: string,
  content: string,
  source: "project" | "global" | "package",
): { agent: AgentConfig } | { error: string } {
  const name = basename(filePath, ".md");

  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter<Record<string, unknown>>(content);
    frontmatter = parsed.frontmatter;
    body = parsed.body;
  } catch (error) {
    return { error: `frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}` };
  }

  for (const key of Object.keys(frontmatter)) {
    if (key in REJECTED_FIELDS) return { error: REJECTED_FIELDS[key]! };
    if (!KNOWN_FIELDS.has(key)) return { error: `unknown field "${key}"` };
  }

  const declaredName = str(frontmatter.name);
  if (declaredName !== undefined && declaredName !== name) {
    return { error: `name "${declaredName}" does not match file name "${name}"` };
  }

  const description = str(frontmatter.description);
  if (description === undefined) return { error: `missing "description"` };

  const thinkingRaw = str(frontmatter.thinking);
  if (thinkingRaw !== undefined && !THINKING_LEVELS.includes(thinkingRaw as ThinkingLevel)) {
    return { error: `"thinking" must be one of ${THINKING_LEVELS.join(", ")}` };
  }

  const promptModeRaw = str(frontmatter.prompt_mode);
  if (promptModeRaw !== undefined && promptModeRaw !== "replace" && promptModeRaw !== "append") {
    return { error: `"prompt_mode" must be "replace" or "append"` };
  }

  let permissions: PermissionRule[] | undefined;
  if (frontmatter.permissions !== undefined) {
    const parsed = parsePermissionRules(frontmatter.permissions);
    if (typeof parsed === "string") return { error: parsed };
    permissions = parsed;
  }

  const maxTokensRaw = frontmatter.max_tokens;
  if (maxTokensRaw !== undefined && int(maxTokensRaw, 1) === undefined) {
    return { error: `"max_tokens" must be a positive integer` };
  }

  const maxCostRaw = frontmatter.max_cost_usd;
  if (maxCostRaw !== undefined && num(maxCostRaw, 0, Number.MAX_SAFE_INTEGER) === undefined) {
    return { error: `"max_cost_usd" must be a non-negative number` };
  }

  const temperatureRaw = frontmatter.temperature;
  if (temperatureRaw !== undefined && num(temperatureRaw, 0, 2) === undefined) {
    return { error: `"temperature" must be a number between 0 and 2` };
  }

  const seedRaw = frontmatter.seed;
  if (seedRaw !== undefined && int(seedRaw, 0) === undefined) {
    return { error: `"seed" must be a non-negative integer` };
  }

  const CONFINEMENT_LEVELS: readonly ConfinementLevel[] = ["none", "policy", "kernel"];
  const confinementRaw = str(frontmatter.confinement);
  if (confinementRaw !== undefined && !CONFINEMENT_LEVELS.includes(confinementRaw as ConfinementLevel)) {
    return { error: `"confinement" must be one of ${CONFINEMENT_LEVELS.join(", ")}` };
  }

  const extensions = extensionsField(frontmatter.extensions);
  if (typeof extensions === "object") return { error: extensions.error };

  const agent: AgentConfig = {
    name,
    description,
    promptMode: promptModeRaw === "append" ? "append" : "replace",
    extensions,
    skills: inherit(frontmatter.skills),
    systemPrompt: body.trim(),
    source,
    filePath,
  };

  const tools = list(frontmatter.tools);
  if (tools !== undefined) agent.tools = tools;

  const model = str(frontmatter.model);
  if (model !== undefined) agent.model = model;

  if (thinkingRaw !== undefined) agent.thinking = thinkingRaw as ThinkingLevel;

  const disallowedTools = list(frontmatter.disallowed_tools);
  if (disallowedTools !== undefined) agent.disallowedTools = disallowedTools;

  if (permissions !== undefined) agent.permissions = permissions;

  const maxTokens = int(frontmatter.max_tokens, 1);
  if (maxTokens !== undefined) agent.maxTokens = maxTokens;

  const maxCostUsd = num(frontmatter.max_cost_usd, 0, Number.MAX_SAFE_INTEGER);
  if (maxCostUsd !== undefined) agent.maxCostUsd = maxCostUsd;

  const temperature = num(frontmatter.temperature, 0, 2);
  if (temperature !== undefined) agent.temperature = temperature;

  const seed = int(frontmatter.seed, 0);
  if (seed !== undefined) agent.seed = seed;

  if (confinementRaw !== undefined) agent.confinement = confinementRaw as ConfinementLevel;

  const isolatedRaw = frontmatter.isolated;
  if (isolatedRaw !== undefined && typeof isolatedRaw !== "boolean") {
    return { error: '"isolated" must be a boolean' };
  }
  if (isolatedRaw !== undefined) agent.isolated = isolatedRaw;

  return { agent };
}

export function loadShippedAgents(): AgentConfig[] {
  const diagnostics: AgentDiagnostic[] = [];
  return loadFromDir(PACKAGE_AGENTS_DIR, "package", diagnostics);
}

function loadFromDir(
  dir: string,
  source: "project" | "global" | "package",
  diagnostics: AgentDiagnostic[],
): AgentConfig[] {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((entry) => entry.endsWith(".md"))
      .sort(compareNames);
  } catch (error) {
    diagnostics.push({
      filePath: dir,
      message: `cannot read directory: ${error instanceof Error ? error.message : String(error)}`,
    });
    return [];
  }

  const agents: AgentConfig[] = [];
  for (const entry of entries) {
    const filePath = join(dir, entry);
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch (error) {
      diagnostics.push({
        filePath,
        message: `cannot read file: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    const result = parseAgentFile(filePath, content, source);
    if ("error" in result) {
      diagnostics.push({ filePath, message: result.error });
      continue;
    }
    agents.push(result.agent);
  }
  return agents;
}

export function discoverAgents(cwd: string, agentDir: string): DiscoveryResult {
  const diagnostics: AgentDiagnostic[] = [];

  const packageAgents = loadFromDir(PACKAGE_AGENTS_DIR, "package", diagnostics);
  const globalAgents = loadFromDir(join(agentDir, "agents"), "global", diagnostics);
  const projectAgents = loadFromDir(join(cwd, ".pi", "agents"), "project", diagnostics);

  const byName = new Map<string, AgentConfig>();
  for (const agent of packageAgents) byName.set(agent.name, agent);
  for (const agent of globalAgents) byName.set(agent.name, agent);
  for (const agent of projectAgents) byName.set(agent.name, agent);

  const agents = [...byName.values()].sort((a, b) => compareNames(a.name, b.name));
  return { agents, diagnostics };
}
