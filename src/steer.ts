/**
 * steer.ts — the parent → child control channel (D5, option b: pi.events).
 *
 * The parent publishes steering commands on the host's shared event bus
 * (`pi.events`), and a running child subscribes to the same bus. This module
 * defines the command types and the publish/subscribe helpers. The child side
 * (subscribing and acting on commands) is deferred to the next phase; this
 * session's runner spawns children without steer handling, and steer/cancel
 * are represented in the schema as job-control modes of `director` that return
 * `jobControl` instead of spawning a child.
 *
 * Commands:
 *   newTask(childId, task)   — replace the running child's task mid-run
 *   switchModel(childId, model) — change the child's model mid-run
 *   cancel(childId)          — abort the child
 *   criterion(childId, expr) — iterate until the expression is true
 */

import type { EventBus } from "@earendil-works/pi-coding-agent";

export type SteerCommandType = "newTask" | "switchModel" | "cancel" | "criterion";

export interface SteerCommandNewTask {
  type: "newTask";
  jobId: string;
  task: string;
}

export interface SteerCommandSwitchModel {
  type: "switchModel";
  jobId: string;
  model: string;
}

export interface SteerCommandCancel {
  type: "cancel";
  jobId: string;
}

export interface SteerCommandCriterion {
  type: "criterion";
  jobId: string;
  expr: string;
}

export type SteerCommand = SteerCommandNewTask | SteerCommandSwitchModel | SteerCommandCancel | SteerCommandCriterion;

/** The channel name on the shared event bus. */
export const STEER_CHANNEL = "pi:agent-director:steer";

/** The channel name for steer command acknowledgements (child → parent). */
export const STEER_ACK_CHANNEL = "pi:agent-director:steer:ack";

/** Publish a steer command on the shared event bus. */
export function publishSteer(events: EventBus, command: SteerCommand): void {
  events.emit(STEER_CHANNEL, command);
}

/** Subscribe to steer commands on the shared event bus. Returns an unsubscribe function. */
export function subscribeSteer(events: EventBus, handler: (command: SteerCommand) => void): () => void {
  return events.on(STEER_CHANNEL, (data: unknown) => {
    if (!isSteerCommand(data)) return;
    handler(data);
  });
}

/** Publish a steer command acknowledgement (child → parent). */
export function publishSteerAck(events: EventBus, jobId: string, ok: boolean, reason?: string): void {
  events.emit(STEER_ACK_CHANNEL, { jobId, ok, reason });
}

/** Subscribe to steer command acknowledgements. Returns an unsubscribe function. */
export function subscribeSteerAck(events: EventBus, handler: (ack: { jobId: string; ok: boolean; reason?: string }) => void): () => void {
  return events.on(STEER_ACK_CHANNEL, (data: unknown) => {
    if (!isSteerAck(data)) return;
    handler(data);
  });
}

function isSteerCommand(value: unknown): value is SteerCommand {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (type !== "newTask" && type !== "switchModel" && type !== "cancel" && type !== "criterion") return false;
  if (typeof record.jobId !== "string" || record.jobId === "") return false;
  if (type === "newTask" && typeof record.task !== "string") return false;
  if (type === "switchModel" && typeof record.model !== "string") return false;
  if (type === "criterion" && typeof record.expr !== "string") return false;
  return true;
}

function isSteerAck(value: unknown): value is { jobId: string; ok: boolean; reason?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.jobId === "string" && typeof record.ok === "boolean";
}
