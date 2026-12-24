/**
 * skills.ts — skill resolution and the arming plan.
 *
 * Pure except for `discoverSkills`, which reads the filesystem once. The plan is a value:
 * given the available skills, the agent's field, the per-call list and the user's message,
 * it says what to arm and what to refuse.
 */

import { loadSkills, type ResourceDiagnostic, type Skill } from "@earendil-works/pi-coding-agent";

export type SkillField = true | false | string[];

export interface SkillPlan {
  disabled: boolean;
  armed: string[];
  missing: string[];
  unmentioned: string[];
  pointers: string[];
}

export interface SkillDiscovery {
  skills: Skill[];
  diagnostics: ResourceDiagnostic[];
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when `prompt` names `skill`. Case-insensitive, word-bounded. */
export function mentions(prompt: string, skill: string): boolean {
  if (skill === "") return false;
  const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`, "i").test(prompt);
}

export interface MentionCache {
  setPrompt(prompt: string): void;
  mentioned(skill: string): boolean;
}

export function createMentionCache(): MentionCache {
  let prompt = "";
  return {
    setPrompt(next: string): void {
      prompt = next;
    },
    mentioned(skill: string): boolean {
      return mentions(prompt, skill);
    },
  };
}

export function pointerLine(skill: Skill): string {
  return `read ${skill.filePath} before starting`;
}

export function planSkills(
  available: readonly Skill[],
  agentField: SkillField,
  callField: readonly string[] | undefined,
  prompt: string,
): SkillPlan {
  const requested = new Set<string>();
  if (Array.isArray(agentField)) for (const name of agentField) requested.add(name);
  if (callField !== undefined) for (const name of callField) requested.add(name);

  const disabled = agentField === false && requested.size === 0;

  const byName = new Map<string, Skill>();
  for (const skill of available) byName.set(skill.name, skill);

  const armed: string[] = [];
  const missing: string[] = [];
  const unmentioned: string[] = [];

  for (const name of [...requested].sort(compareNames)) {
    const skill = byName.get(name);
    if (skill === undefined) {
      missing.push(name);
      continue;
    }
    if ("disableModelInvocation" in skill && skill.disableModelInvocation && !mentions(prompt, name)) {
      unmentioned.push(name);
      continue;
    }
    armed.push(name);
  }

  const pointers = armed.map((name) => pointerLine(byName.get(name)!));
  return { disabled, armed, missing, unmentioned, pointers };
}

export function discoverSkills(
  cwd: string,
  agentDir: string,
  skillPaths: readonly string[] = [],
): SkillDiscovery {
  const result = loadSkills({ cwd, agentDir, skillPaths: [...skillPaths], includeDefaults: true });
  return {
    skills: [...result.skills].sort((a, b) => compareNames(a.name, b.name)),
    diagnostics: result.diagnostics,
  };
}
