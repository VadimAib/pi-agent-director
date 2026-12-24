/**
 * src/settings.ts — persistent settings for director.
 *
 * Pattern: applyAndEmitLoaded / saveAndEmitChanged (sources/104).
 * Global (personal) settings in settings.json, project settings in .pi/settings.json
 * (after trust). Project overrides global by name. Corrupt file falls back to defaults.
 * Pure module: no host import, no process access beyond fs/path. index.ts owns event
 * emission (applyAndEmitLoaded / saveAndEmitChanged) and wiring to pi.getFlag.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface DirectorSettings {
  /** Maximum concurrent children in `tasks[]` mode. */
  maxConcurrent: number;
  /** Default max turns per child; 0 = unlimited. */
  defaultMaxTurns: number;
  /** Grace turns allowed after a budget wrap-up before abort. */
  graceTurns: number;
  /** Allow children to run at the kernel confinement level. */
  directorAllowKernel: boolean;
}

export const DEFAULT_SETTINGS: DirectorSettings = {
  maxConcurrent: 4,
  defaultMaxTurns: 0,
  graceTurns: 1,
  directorAllowKernel: false,
};

const PERSONAL_SETTINGS_FILE = "settings.json";
const PROJECT_SETTINGS_FILE = ".pi/settings.json";

/** Resolve the personal (global) settings file path. */
function personalSettingsPath(): string {
  return join(getAgentDir(), PERSONAL_SETTINGS_FILE);
}

/** Resolve the project settings file path. */
function projectSettingsPath(cwd: string): string {
  return join(cwd, PROJECT_SETTINGS_FILE);
}

/** Read a JSON settings file, returning undefined on any error (corrupt, missing, wrong shape). */
function readSettingsFile(path: string): DirectorSettings | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  return {
    maxConcurrent:
      typeof record.maxConcurrent === "number" && Number.isFinite(record.maxConcurrent) && record.maxConcurrent > 0
        ? record.maxConcurrent
        : DEFAULT_SETTINGS.maxConcurrent,
    defaultMaxTurns:
      typeof record.defaultMaxTurns === "number" && Number.isInteger(record.defaultMaxTurns) && record.defaultMaxTurns >= 0
        ? record.defaultMaxTurns
        : DEFAULT_SETTINGS.defaultMaxTurns,
    graceTurns:
      typeof record.graceTurns === "number" && Number.isInteger(record.graceTurns) && record.graceTurns >= 0
        ? record.graceTurns
        : DEFAULT_SETTINGS.graceTurns,
    directorAllowKernel:
      typeof record.directorAllowKernel === "boolean"
        ? record.directorAllowKernel
        : DEFAULT_SETTINGS.directorAllowKernel,
  };
}

/** Write a settings file. */
function writeSettingsFile(path: string, settings: DirectorSettings): void {
  writeFileSync(path, JSON.stringify(settings, null, 2), "utf-8");
}

/** Load settings: global (personal) merged with project (project overrides by name).
 *  Corrupt or missing files fall back to defaults silently. */
export function loadSettings(cwd: string): DirectorSettings {
  let merged = { ...DEFAULT_SETTINGS };
  const personal = readSettingsFile(personalSettingsPath());
  if (personal !== undefined) {
    merged = { ...merged, ...personal };
  }
  const project = readSettingsFile(projectSettingsPath(cwd));
  if (project !== undefined) {
    merged = { ...merged, ...project }; // project overrides global by name
  }
  return merged;
}

/** Save settings to the given layer: "personal" or "project". */
export function saveSettings(settings: DirectorSettings, layer: "personal" | "project", cwd?: string): void {
  const path = layer === "personal" ? personalSettingsPath() : projectSettingsPath(cwd ?? process.cwd());
  writeSettingsFile(path, settings);
}

/** Reset a layer to defaults. */
export function resetSettings(layer: "personal" | "project", cwd?: string): void {
  const path = layer === "personal" ? personalSettingsPath() : projectSettingsPath(cwd ?? process.cwd());
  writeSettingsFile(path, DEFAULT_SETTINGS);
}
