/**
 * src/output-file.ts — Streaming JSONL output file for agent transcripts.
 *
 * Creates a per-job output file that streams conversation turns as JSONL,
 * matching Claude Code's task output file format.
 *
 * Path layout: tmpdir()/pi-agent-director-{uid}/{encoded-cwd}/{sessionId}/tasks/{jobId}.output
 */

import { appendFileSync, chmodSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Encode a cwd path as a filesystem-safe directory name. Handles:
 *   - POSIX:   "/home/user/project"        → "home-user-project"
 *   - Windows: "C:\Users\foo\project"      → "Users-foo-project"
 *   - UNC:     "\\\\server\\share\\project"  → "server-share-project"
 */
export function encodeCwd(cwd: string): string {
  return cwd
    .replace(/[/\\]/g, "-")        // both separators → dash
    .replace(/^[A-Za-z]:-/, "")    // strip Windows drive prefix ("C:-")
    .replace(/^-+/, "");           // strip leading dashes (POSIX root, UNC)
}

/** Create the output file root directory, ensuring it exists with 0o700 permissions. */
export function createOutputFileRoot(uid: number): string {
  const root = join(tmpdir(), `pi-agent-director-${uid}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // chmod is a no-op on Windows and throws on some Windows filesystems.
  try {
    chmodSync(root, 0o700);
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
  return root;
}

/** Create the output file path, ensuring all parent directories exist.
 *  Mirrors Claude Code's layout: /tmp/{prefix}-{uid}/{encoded-cwd}/{sessionId}/tasks/{agentId}.output */
export function createOutputFilePath(
  cwd: string,
  jobId: string,
  sessionId: string,
  uid: number,
): string {
  const encoded = encodeCwd(cwd);
  const root = createOutputFileRoot(uid);
  const dir = join(root, encoded, sessionId, "tasks");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${jobId}.output`);
}

/** Write the initial user prompt entry as the first JSONL line. */
export function writeInitialEntry(
  path: string,
  jobId: string,
  prompt: string,
  cwd: string,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const entry = {
    isSidechain: true,
    jobId,
    type: "user",
    message: { role: "user", content: prompt },
    timestamp: new Date().toISOString(),
    cwd,
  };
  writeFileSync(path, JSON.stringify(entry) + "\n", "utf-8");
}

/** Append a single JSONL entry to the output file. Write errors are ignored. */
export function appendEntry(path: string, entry: unknown): void {
  try {
    appendFileSync(path, JSON.stringify(entry) + "\n", "utf-8");
  } catch {
    /* ignore write errors */
  }
}

/** Append a final outcome entry to the output file before cleanup.
 *  This makes the digest recoverable after a session restart (Q72): the job record
 *  holds only metadata, but the output file retains the final result.
 */
export function appendFinalEntry(
  path: string,
  entry: {
    status: "completed" | "failed";
    tokens?: number;
    cost?: number;
    durationMs?: number;
    error?: string;
    sessionFile?: string;
    confinementLevel?: string;
    result?: unknown;
  },
): void {
  try {
    appendFileSync(
      path,
      JSON.stringify({
        isSidechain: true,
        type: "final",
        ...entry,
        timestamp: new Date().toISOString(),
      }) + "\n",
      "utf-8",
    );
  } catch {
    /* ignore write errors */
  }
}

/** Remove the output file and its parent task directory if empty. */
export function cleanupOutputFile(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* ignore cleanup errors */
  }
}
