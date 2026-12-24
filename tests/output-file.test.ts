/**
 * tests/output-file.test.ts — unit tests for the JSONL output-file module (Q7b).
 *
 * Tests encodeCwd, createOutputFilePath, writeInitialEntry, appendEntry,
 * and cleanupOutputFile. Uses the real temp directory and cleans up after itself.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  encodeCwd,
  createOutputFilePath,
  writeInitialEntry,
  appendEntry,
  cleanupOutputFile,
} from "../src/output-file.ts";

const testRoot = mkdtempSync(join(tmpdir(), "pi-agent-director-test-"));

beforeEach(() => {
  // Fresh root per test run; individual test dirs are cleaned up afterEach.
});

afterEach(() => {
  try {
    rmSync(testRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("encodeCwd", () => {
  it("encodes a POSIX path", () => {
    expect(encodeCwd("/home/user/project")).toBe("home-user-project");
    expect(encodeCwd("/tmp/foo/bar")).toBe("tmp-foo-bar");
  });

  it("encodes a Windows path", () => {
    expect(encodeCwd("C:\\Users\\foo\\project")).toBe("Users-foo-project");
    expect(encodeCwd("C:\\")).toBe("");
  });

  it("encodes a UNC path", () => {
    expect(encodeCwd("\\\\server\\share\\project")).toBe("server-share-project");
  });

  it("strips leading dashes from POSIX root", () => {
    expect(encodeCwd("/")).toBe("");
    expect(encodeCwd("//root")).toBe("root");
  });
});

describe("createOutputFilePath", () => {
  it("creates the directory tree and returns the output path", () => {
    const cwd = "/home/user/my-project";
    const jobId = "director-123";
    const sessionId = "session-456";
    const uid = 1000;

    const path = createOutputFilePath(cwd, jobId, sessionId, uid);

    expect(path).toBe(
      join(tmpdir(), `pi-agent-director-${uid}`, "home-user-my-project", sessionId, "tasks", `${jobId}.output`),
    );
    // The directory is created, but the file itself is written later by writeInitialEntry.
    const parentDir = dirname(path);
    expect(existsSync(parentDir!)).toBe(true);
  });

  it("uses uid 0 when getuid is not available (Windows)", () => {
    const path = createOutputFilePath("/cwd", "job-1", "session-1", 0);
    expect(path).toContain(`pi-agent-director-0`);
    const parentDir = dirname(path);
    expect(existsSync(parentDir!)).toBe(true);
  });
});

describe("writeInitialEntry", () => {
  it("writes a JSONL entry with the initial user prompt", () => {
    const path = join(testRoot, "test.output");
    writeInitialEntry(path, "job-1", "hello world", "/cwd");

    const content = readFileSync(path, "utf-8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(1);

    const entry = JSON.parse(lines[0]!);
    expect(entry.isSidechain).toBe(true);
    expect(entry.jobId).toBe("job-1");
    expect(entry.type).toBe("user");
    expect(entry.message).toEqual({ role: "user", content: "hello world" });
    expect(entry.timestamp).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(entry.cwd).toBe("/cwd");
  });

  it("writes a trailing newline", () => {
    const path = join(testRoot, "test.output");
    writeInitialEntry(path, "job-1", "prompt", "/cwd");
    const content = readFileSync(path, "utf-8");
    expect(content.endsWith("\n")).toBe(true);
  });
});

describe("appendEntry", () => {
  it("appends a JSONL entry to an existing file", () => {
    const path = join(testRoot, "test.output");
    writeInitialEntry(path, "job-1", "prompt", "/cwd");

    appendEntry(path, { isSidechain: true, type: "assistant", message: { role: "assistant", content: "reply" } });
    appendEntry(path, { isSidechain: true, type: "assistant", message: { role: "assistant", content: "reply 2" } });

    const content = readFileSync(path, "utf-8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(3);

    const entry2 = JSON.parse(lines[1]!);
    expect(entry2.type).toBe("assistant");
    expect(entry2.message.content).toBe("reply");

    const entry3 = JSON.parse(lines[2]!);
    expect(entry3.message.content).toBe("reply 2");
  });

  it("ignores write errors silently", () => {
    // Append to a non-existent directory — should not throw.
    const path = join(testRoot, "nonexistent", "test.output");
    expect(() => appendEntry(path, { foo: "bar" })).not.toThrow();
  });
});

describe("cleanupOutputFile", () => {
  it("removes the output file", () => {
    const path = join(testRoot, "test.output");
    writeInitialEntry(path, "job-1", "prompt", "/cwd");
    expect(existsSync(path)).toBe(true);

    cleanupOutputFile(path);
    expect(existsSync(path)).toBe(false);
  });

  it("ignores missing files", () => {
    expect(() => cleanupOutputFile(join(testRoot, "does-not-exist.output"))).not.toThrow();
  });
});
