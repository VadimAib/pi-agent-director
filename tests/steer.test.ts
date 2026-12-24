/**
 * steer.test.ts — cross-process steer delivery via ChildClient.
 * cancel → client.abort(), newTask/switchModel/criterion → client.followUp().
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverSteer, steerClients } from "../src/director-tool.ts";
import type { ChildClient } from "../src/runner.ts";
import type { SteerCommand } from "../src/steer.ts";

type MockClient = ChildClient & {
  abort: ReturnType<typeof vi.fn>;
  followUp: ReturnType<typeof vi.fn>;
};

function mockClient(): MockClient {
  const abort = vi.fn();
  const followUp = vi.fn();
  return {
    abort,
    followUp,
    start: vi.fn(),
    stop: vi.fn(),
    onEvent: vi.fn(() => () => {}),
    getStderr: vi.fn(() => ""),
    prompt: vi.fn(),
    waitForIdle: vi.fn(),
    getSessionStats: vi.fn(),
    getLastAssistantText: vi.fn(),
    getMessages: vi.fn(),
    switchSession: vi.fn(),
  } as unknown as MockClient;
}

describe("deliverSteer", () => {
  beforeEach(() => {
    steerClients.clear();
  });

  it("delivers cancel via client.abort", () => {
    const client = mockClient();
    steerClients.set("job-1", client);
    const command: SteerCommand = { type: "cancel", jobId: "job-1" };
    const result = deliverSteer("job-1", command);

    expect(result).toBe(true);
    expect(client.abort).toHaveBeenCalledTimes(1);
    expect(client.followUp).not.toHaveBeenCalled();
  });

  it("delivers newTask via client.followUp", () => {
    const client = mockClient();
    steerClients.set("job-1", client);
    const command: SteerCommand = { type: "newTask", jobId: "job-1", task: "do something" };
    const result = deliverSteer("job-1", command);

    expect(result).toBe(true);
    expect(client.followUp).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(client.followUp.mock.calls[0]![0] as string);
    expect(payload.kind).toBe("steer");
    expect(payload.type).toBe("newTask");
    expect(payload.task).toBe("do something");
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("delivers switchModel via client.followUp", () => {
    const client = mockClient();
    steerClients.set("job-1", client);
    const command: SteerCommand = { type: "switchModel", jobId: "job-1", model: "anthropic/claude-3" };
    const result = deliverSteer("job-1", command);

    expect(result).toBe(true);
    expect(client.followUp).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(client.followUp.mock.calls[0]![0] as string);
    expect(payload.type).toBe("switchModel");
    expect(payload.model).toBe("anthropic/claude-3");
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("delivers criterion via client.followUp", () => {
    const client = mockClient();
    steerClients.set("job-1", client);
    const command: SteerCommand = { type: "criterion", jobId: "job-1", expr: "tokens < 1000" };
    const result = deliverSteer("job-1", command);

    expect(result).toBe(true);
    expect(client.followUp).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(client.followUp.mock.calls[0]![0] as string);
    expect(payload.type).toBe("criterion");
    expect(payload.expr).toBe("tokens < 1000");
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("returns false when no client is registered for the job", () => {
    const command: SteerCommand = { type: "cancel", jobId: "unknown-job" };
    const result = deliverSteer("unknown-job", command);
    expect(result).toBe(false);
  });
});
