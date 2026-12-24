/**
 * result.ts — truncation, the envelope, and `outputSchema`. Pure formatting; it never
 * dispatches and never touches a process.
 *
 * The envelope is one line, positional and stable, so a human reading a transcript and a
 * codemode script reading `structuredContent` see the same facts:
 *
 *   [scout ok tokens=12400/150000 cost=$0.0123 ctx=8% session=/path/to.jsonl]
 */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { UNLIMITED, ceilingOrNull, formatCost, formatTokens, type UsageTotals } from "./budget.ts";

export type BriefStatus = "ok" | "timeout" | "aborted" | "error";

export const BRIEF_STATUSES: readonly BriefStatus[] = ["ok", "timeout", "aborted", "error"];

export interface BriefOutcome {
  label: string;
  status: BriefStatus;
  durationMs?: number;
  tokens: number;
  maxTokens: number;
  cost: number | undefined;
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  confinementLevel?: string;
  /** True when the child ran in an isolated temporary directory. */
  isolated?: boolean;
  sessionRemaining?: number;
  budgetReason?: string;
  stopReason?: string;
  usage?: UsageTotals;
  text: string;
  budgetSource?: "call" | "session" | "agent" | "none";
}

export interface BriefStructured {
  label: string;
  status: BriefStatus;
  durationMs?: number | null;
  tokens: number;
  maxTokens: number | null;
  cost: number | null;
  contextPercent: number | null;
  sessionFile: string | null;
  confinementLevel: string | null;
  /** True when the child ran in an isolated temporary directory; null when not isolated. */
  isolated: boolean | null;
  sessionRemaining: number | null;
  truncated: boolean;
  steps?: BriefStructured[];
  over?: number;
  budgetReason?: string | null;
  stopReason?: string | null;
  budgetSource?: "call" | "session" | "agent" | "none";
}

export interface BriefDetails extends BriefStructured {
  text?: string;
  stderr?: string;
}

const stepFields = {
  label: Type.String(),
  status: Type.Union(BRIEF_STATUSES.map((status) => Type.Literal(status))),
  durationMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  tokens: Type.Number(),
  maxTokens: Type.Union([Type.Number(), Type.Null()]),
  cost: Type.Union([Type.Number(), Type.Null()]),
  contextPercent: Type.Union([Type.Number(), Type.Null()]),
  sessionFile: Type.Union([Type.String(), Type.Null()]),
  confinementLevel: Type.Union([Type.String(), Type.Null()]),
  isolated: Type.Union([Type.Boolean(), Type.Null()]),
  sessionRemaining: Type.Union([Type.Number(), Type.Null()]),
  truncated: Type.Boolean(),
  over: Type.Optional(Type.Number()),
  budgetReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  stopReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};

const agentStepSchema = Type.Object(stepFields);

export const directorOutputSchema = Type.Object({
  ...stepFields,
  steps: Type.Optional(Type.Array(agentStepSchema)),
});

export const JOB_STATUSES = ["running", "completed", "failed", "interrupted", "cancelled"] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const jobStatusSchema = Type.Object({
  jobId: Type.String(),
  status: Type.Union(JOB_STATUSES.map((status) => Type.Literal(status))),
  error: Type.Optional(Type.String()),
  sessionFile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

export const directorToolOutputSchema = Type.Union([directorOutputSchema, jobStatusSchema]);

export interface FormatOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface FormattedResult {
  content: string;
  truncated: boolean;
  structuredContent: BriefStructured;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function envelopeLine(outcome: BriefOutcome): string {
  const context =
    typeof outcome.contextPercent === "number" && Number.isFinite(outcome.contextPercent)
      ? `ctx=${Math.round(outcome.contextPercent)}%`
      : "ctx=?";
  const session = outcome.sessionFile === undefined ? "session=none" : `session=${outcome.sessionFile}`;
  const left = outcome.sessionRemaining === undefined ? "" : ` left=${outcome.sessionRemaining}`;
  const over =
    outcome.maxTokens !== UNLIMITED && outcome.tokens > outcome.maxTokens
      ? ` over=+${outcome.tokens - outcome.maxTokens}`
      : "";
  const tokens =
    typeof outcome.tokens === "number" && Number.isFinite(outcome.tokens) ? outcome.tokens : 0;
  const maxTokens =
    typeof outcome.maxTokens === "number" && Number.isFinite(outcome.maxTokens)
      ? outcome.maxTokens
      : UNLIMITED;
  const duration = outcome.durationMs === undefined ? "" : ` dur=${formatDuration(outcome.durationMs)}`;
  return `[${outcome.label ?? "?"} ${outcome.status ?? "?"}${duration} ${formatTokens(tokens, maxTokens)}${over}${left} cost=${formatCost(outcome.cost)} ${context} ${session}]`;
}

export function budgetLine(outcome: BriefOutcome): string | undefined {
  return outcome.budgetReason === undefined ? undefined : `[budget] ${outcome.budgetReason}`;
}

export function stopReasonLine(outcome: BriefOutcome): string | undefined {
  return outcome.stopReason === undefined ? undefined : `[aborted] ${outcome.stopReason}`;
}

export function formatResult(outcome: BriefOutcome, options: FormatOptions = {}): FormattedResult {
  const limit = {
    maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
  const body = truncateHead(outcome.text, limit);
  const budget = budgetLine(outcome);
  const stop = stopReasonLine(outcome);
  const parts = [envelopeLine(outcome)];
  if (budget !== undefined) parts.push(budget);
  if (stop !== undefined) parts.push(stop);
  const header = parts.join("\n");
  const content = body.truncated
    ? `${header}\n${body.content}\n[truncated: ${body.totalLines} lines, ${body.totalBytes} bytes total]`
    : `${header}\n${body.content}`;

  return {
    content,
    truncated: body.truncated,
    structuredContent: {
      label: outcome.label,
      status: outcome.status,
      durationMs: outcome.durationMs ?? null,
      tokens: outcome.tokens,
      maxTokens: ceilingOrNull(outcome.maxTokens),
      cost: outcome.cost ?? null,
      contextPercent:
        typeof outcome.contextPercent === "number" && Number.isFinite(outcome.contextPercent)
          ? outcome.contextPercent
          : null,
      sessionFile: outcome.sessionFile ?? null,
      confinementLevel: outcome.confinementLevel ?? null,
      isolated: outcome.isolated ?? null,
      sessionRemaining: outcome.sessionRemaining ?? null,
      truncated: body.truncated,
      over: outcome.maxTokens === UNLIMITED ? 0 : Math.max(0, outcome.tokens - outcome.maxTokens),
      budgetReason: outcome.budgetReason ?? null,
      stopReason: outcome.stopReason ?? null,
      budgetSource: outcome.budgetSource ?? "none",
    },
  };
}
