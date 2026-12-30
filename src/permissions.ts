/**
 * permissions.ts — the permission rule model, its evaluation, and path canonicalization.
 *
 * Pure except for `realpath`: no process, no clock, no network. The one I/O is
 * `realpathSync`, and it is the point of the module — a rule matched against a lexical
 * path is decorative, because a symlink walks around it.
 *
 * Model:
 *
 *   - A rule is `{ action, resource, effect }`. `action` is a tool name, `resource` is a
 *     path or a command line, `effect` is `allow` or `deny`.
 *   - Last matching rule wins, so "deny everything, allow exceptions" is written top-down.
 *   - No matching rule means allow. The model is a filter layered on the parent's
 *     `--tools` list, not a whitelist; a whitelist is a leading catch-all deny.
 *   - `effect: ask` is a load error: a headless child has no one to ask.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

export type PermissionEffect = "allow" | "deny";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

export type ResourceKind = "path" | "command";

export interface PermissionRequest {
  action: string;
  resource: string;
  kind: ResourceKind;
  cwd: string;
}

export interface PermissionDecision {
  effect: PermissionEffect;
  rule?: PermissionRule;
  ruleIndex?: number;
  resource: string;
}

const RULE_FIELDS: ReadonlySet<string> = new Set(["action", "resource", "effect"]);

const PATH_SEPARATORS = sep === "/" ? "/" : /[\\/]/;

const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/g;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function parsePermissionRules(value: unknown): PermissionRule[] | string {
  if (!Array.isArray(value)) return `"permissions" must be an array`;

  const rules: PermissionRule[] = [];
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return `permissions[${index}] must be an object`;
    }
    const rule = raw as Record<string, unknown>;
    for (const key of Object.keys(rule)) {
      if (!RULE_FIELDS.has(key)) return `permissions[${index}] has unknown field "${key}"`;
    }
    const action = nonEmpty(rule.action);
    const resource = nonEmpty(rule.resource);
    const effect = nonEmpty(rule.effect);
    if (action === undefined) return `permissions[${index}].action must be a non-empty string`;
    if (resource === undefined) return `permissions[${index}].resource must be a non-empty string`;
    if (effect === "ask") {
      return `permissions[${index}].effect "ask" is not supported in subagents; use "allow" or "deny"`;
    }
    if (effect !== "allow" && effect !== "deny") {
      return `permissions[${index}].effect must be "allow" or "deny"`;
    }
    rules.push({ action, resource, effect });
  }
  return rules;
}

export function canonicalizePath(input: string, cwd: string): string {
  return realpathDeep(isAbsolute(input) ? input : joinUnnormalized(cwd, input));
}

function joinUnnormalized(cwd: string, input: string): string {
  return cwd.endsWith(sep) ? cwd + input : cwd + sep + input;
}

function realpathDeep(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    const parent = dirname(target);
    if (parent === target) return target;
    return join(realpathDeep(parent), basename(target));
  }
}

function pathSegments(value: string): string[] {
  return value.split(PATH_SEPARATORS).filter((part) => part !== "");
}

function patternSegments(pattern: string): string[] {
  return pattern.replace(/\\/g, "/").split("/").filter((part) => part !== "");
}

function escapeLiteral(char: string): string {
  return char.replace(REGEXP_SPECIALS, "\\$&");
}

function segmentRegExp(pattern: string): RegExp {
  let source = "";
  for (const char of pattern) {
    if (char === "*") source += "[^/\\\\]*";
    else if (char === "?") source += "[^/\\\\]";
    else source += escapeLiteral(char);
  }
  return new RegExp(`^${source}$`);
}

function commandRegExp(pattern: string): RegExp {
  let source = "^";
  let inSingle = false;
  let inDouble = false;

  for (const char of pattern) {
    if (inSingle) {
      if (char === "'") {
        inSingle = false;
        source += "'";
      } else {
        source += escapeLiteral(char);
      }
    } else if (inDouble) {
      if (char === '"') {
        inDouble = false;
        source += '"';
      } else if (char === "*") {
        source += "[\\s\\S]*?";
      } else if (char === "?") {
        source += "[\\s\\S]";
      } else {
        source += escapeLiteral(char);
      }
    } else {
      if (char === "'") {
        inSingle = true;
        source += "'";
      } else if (char === '"') {
        inDouble = true;
        source += '"';
      } else if (char === "*") {
        source += "(?:[^;|&$()\\n`\"'\\\\]|\"[^\"]*\"|'[^']*')*";
      } else if (char === "?") {
        source += "[^;|&$()\\n`\"'\\\\]";
      } else {
        source += escapeLiteral(char);
      }
    }
  }

  source += "$";
  return new RegExp(source);
}

function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  const compiled = pattern.map((part) => (part === "**" ? null : segmentRegExp(part)));
  const seen = new Set<number>();
  const width = path.length + 1;

  function walk(pi: number, si: number): boolean {
    const key = pi * width + si;
    if (seen.has(key)) return false;
    seen.add(key);

    while (pi < pattern.length) {
      if (pattern[pi] === "**") {
        let next = pi + 1;
        while (next < pattern.length && pattern[next] === "**") next += 1;
        if (next === pattern.length) return true;
        for (let skip = si; skip <= path.length; skip += 1) {
          if (walk(next, skip)) return true;
        }
        return false;
      }
      if (si >= path.length) return false;
      if (!compiled[pi]!.test(path[si]!)) return false;
      pi += 1;
      si += 1;
    }
    return si === path.length;
  }

  return walk(0, 0);
}

function canonicalizePattern(pattern: string, cwd: string): string {
  const parts = pattern.replace(/\\/g, "/").split("/");
  const firstWildcard = parts.findIndex((part) => part.includes("*") || part.includes("?"));
  if (firstWildcard === -1) return canonicalizePath(pattern, cwd);
  if (firstWildcard === 0) return pattern;
  const prefix = parts.slice(0, firstWildcard).join("/");
  const tail = parts.slice(firstWildcard).join("/");
  return `${canonicalizePath(prefix, cwd)}/${tail}`;
}

/** Canonicalize `cwd` (resolved against `projectRoot` when relative) and confirm
 *  the result stays inside `projectRoot`. Rejects `..` escapes, absolute paths
 *  outside the project, and symlink targets outside the project. Returns the
 *  canonical path to spawn the child in. */
export function confineCwd(
  cwd: string,
  projectRoot: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const canonicalRoot = canonicalizePath(projectRoot, projectRoot);
  const canonical = canonicalizePath(cwd, projectRoot);
  const inside =
    canonical === canonicalRoot || canonical.startsWith(canonicalRoot + sep);
  if (!inside) {
    return {
      ok: false,
      error: `child cwd "${cwd}" resolves outside the project root "${projectRoot}"`,
    };
  }
  return { ok: true, path: canonical };
}

export function matchPathPattern(
  pattern: string,
  canonicalPath: string,
  canonicalCwd: string,
): boolean {
  if (!pattern.includes("/") && !pattern.includes("\\")) {
    return segmentRegExp(pattern).test(basename(canonicalPath));
  }
  const absolute = isAbsolute(pattern) ? pattern : join(canonicalCwd, pattern);
  return matchSegments(patternSegments(canonicalizePattern(absolute, canonicalCwd)), pathSegments(canonicalPath));
}

export function matchCommandPattern(pattern: string, command: string): boolean {
  return commandRegExp(pattern).test(command);
}

export function evaluatePermission(
  rules: readonly PermissionRule[],
  request: PermissionRequest,
): PermissionDecision {
  const isPath = request.kind === "path";
  const resource = isPath ? canonicalizePath(request.resource, request.cwd) : request.resource;
  const canonicalCwd = isPath ? canonicalizePath(request.cwd, request.cwd) : request.cwd;

  let decision: PermissionDecision = { effect: "allow", resource };

  for (const [index, rule] of rules.entries()) {
    if (!segmentRegExp(rule.action).test(request.action)) continue;
    const matched = isPath
      ? matchPathPattern(rule.resource, resource, canonicalCwd)
      : matchCommandPattern(rule.resource, resource);
    if (!matched) continue;
    decision = { effect: rule.effect, rule, ruleIndex: index, resource };
  }

  return decision;
}

export function describeDecision(
  decision: PermissionDecision,
  request: PermissionRequest,
): string {
  const target = decision.resource;
  if (decision.rule === undefined) {
    return `allowed ${request.action} on ${target}: no rule matched`;
  }
  const verdict = decision.effect === "deny" ? "denied" : "allowed";
  const { action, resource } = decision.rule;
  return `${verdict} ${request.action} on ${target} by permissions[${decision.ruleIndex}] {action: "${action}", resource: "${resource}"}`;
}

export function enforceToolCall(
  rules: readonly PermissionRule[],
  rulesError: string | undefined,
  event: { toolName: string; input: unknown },
  cwd: string,
): { block: true; reason: string } | undefined {
  if (rulesError !== undefined) {
    return { block: true, reason: `permission rules are unusable: ${rulesError}` };
  }
  if (rules.length === 0) return undefined;

  const input =
    typeof event.input === "object" && event.input !== null
      ? (event.input as Record<string, unknown>)
      : {};
  const path = typeof input.path === "string" ? input.path : undefined;
  const command = typeof input.command === "string" ? input.command : undefined;
  const resource = path ?? command;
  if (resource === undefined) return undefined;

  const request: PermissionRequest = {
    action: event.toolName,
    resource,
    kind: path !== undefined ? "path" : "command",
    cwd,
  };
  const decision = evaluatePermission(rules, request);
  if (decision.effect !== "deny") return undefined;
  return { block: true, reason: describeDecision(decision, request) };
}
