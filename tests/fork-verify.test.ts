/**
 * tests/fork-verify.test.ts — закрепляет открытые форки (fork-verify skill).
 *
 * Каждый тест называет свой форк и утверждает текущее поведение кода.
 * Правило skill: тест документирует то, что ЕСТЬ, не меняя production-кода.
 * Если тест падает — форк реальный, оставляем для человека.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { planDirector } from "../src/tool.ts";

// ---------------------------------------------------------------------------
// Пиннутые форки (код уже отвечает; тест утверждает ответ)
// ---------------------------------------------------------------------------

describe("fork: steer channel (D6) — Pinned", () => {
  it("план steer возвращает jobControl, не порождая ребёнка", () => {
    const result = planDirector({ steer: { jobId: "job-1", task: "new task" } });
    if ("error" in result) throw new Error(result.error);
    expect(result.plan.mode).toBe("steer");
    expect(result.plan.steer).toEqual({ jobId: "job-1", task: "new task" });
  });

  it("план cancel возвращает jobControl, не порождая ребёнка", () => {
    const result = planDirector({ cancel: { jobId: "job-3" } });
    if ("error" in result) throw new Error(result.error);
    expect(result.plan.mode).toBe("cancel");
    expect(result.plan.cancel).toEqual({ jobId: "job-3" });
  });
});

describe("fork: criterion expression (F2) — Pinned", () => {
  it("fixed criterion 'complete' is recognised", async () => {
    const { parseCriterion } = await import("../src/criterion.ts");
    const r = parseCriterion("complete");
    if ("error" in r) throw new Error(r.error);
    expect(r.criterion.kind).toBe("complete");
  });

  it("unknown string is treated as JS expression", async () => {
    const { parseCriterion } = await import("../src/criterion.ts");
    const r = parseCriterion("tokens < 1000");
    if ("error" in r) throw new Error(r.error);
    expect(r.criterion.kind).toBe("expression");
    expect(r.criterion.expr).toBe("tokens < 1000");
  });
});

describe("fork: nested delegation rejected — Pinned", () => {
  it("planDirector не содержит режима для порождения director-внуков", () => {
    // planDirector поддерживает только single/tasks/chain/steer/cancel.
    // Нет режима "director spawns director" — nested delegation отражён в коде как отсутствие.
    const modes = ["task", "tasks", "chain", "steer", "cancel"];
    for (const mode of modes) {
      const input: Record<string, unknown> = {};
      input[mode] = mode === "task" ? { task: "x" } : mode === "tasks" ? [{ task: "x" }] : mode === "chain" ? [{ task: "x" }] : mode === "steer" ? { jobId: "j", task: "t" } : { jobId: "j" };
      const result = planDirector(input);
      if ("error" in result) continue;
      expect(result.plan.mode).not.toBe("nested" as any);
      expect(result.plan.mode).not.toBe("grandchild" as any);
    }
  });
});

// ---------------------------------------------------------------------------
// Отсутствующие форки (фича не существует; тест утверждает отсутствие)
// ---------------------------------------------------------------------------

describe("fork: cross-extension API (SubagentsAPI / protocol-v2) — Present", () => {
  it("src использует Symbol.for для публикации SubagentsAPI", () => {
    const apiSrc = readFileSync(new URL("../src/subagents-api.ts", import.meta.url), "utf-8");
    const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
    expect(apiSrc).toContain("Symbol.for");
    expect(apiSrc).toContain("SubagentsAPI");
    expect(apiSrc).toContain("publishSubagentsAPI");
    expect(apiSrc).toContain("getSubagentsAPI");
    expect(apiSrc).toContain('Symbol.for("pi:service:agent-director")');
    expect(indexSrc).toContain("createSubagentsAPI");
    expect(indexSrc).toContain("publishSubagentsAPI");
    expect(indexSrc).toContain("SUBAGENTS_API_KEY");
  });

  it("src не реализует protocol-v2 конверты (отдельная фича, не в этой сессии)", () => {
    const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
    expect(src).not.toContain("PROTOCOL_VERSION");
    expect(src).not.toContain("protocol-v2");
    expect(src).not.toContain("protocolV2");
    expect(src).not.toContain("ownerRef");
    expect(src).not.toContain("controllerToken");
  });
});

describe("fork: output files (JSONL транскрипты) — Present", () => {
  it("src содержит модуль output-файлов с потоковой записью транскриптов", () => {
    const src = readFileSync(new URL("../src/output-file.ts", import.meta.url), "utf-8");
    expect(src).toContain("encodeCwd");
    expect(src).toContain("createOutputFilePath");
    expect(src).toContain("writeInitialEntry");
    expect(src).toContain("appendEntry");
    expect(src).toContain("cleanupOutputFile");
    expect(src).toMatch(/JSONL|jsonl/i);
  });

  it("src вызывает output-файлы из director-tool.ts и runner.ts", () => {
    const directorSrc = readFileSync(new URL("../src/director-tool.ts", import.meta.url), "utf-8");
    expect(directorSrc).toContain("writeInitialEntry");
    expect(directorSrc).toContain("cleanupOutputFile");
    expect(directorSrc).toContain("createOutputFilePath");

    const runnerSrc = readFileSync(new URL("../src/runner.ts", import.meta.url), "utf-8");
    expect(runnerSrc).toContain("writeInitialEntry");
    expect(runnerSrc).toContain("appendEntry");
    expect(runnerSrc).toContain("outputFilePath");
  });
});

describe("fork: kernel sandbox (D7+) — Absent / Blocked", () => {
  it("runner.ts порождает детей без sandbox-обёртки (unsandboxed passthrough); pi-confinement-core только упомянут в комментарии как будущее, не импортирован", () => {
    const src = readFileSync(new URL("../src/runner.ts", import.meta.url), "utf-8");
    expect(src).toContain("unsandboxed");
    expect(src).toContain("passthrough");
    expect(src).not.toContain("bubblewrap");
    expect(src).not.toContain("seatbelt");
    // pi-confinement-core может быть упомянут в комментарии как план, но не должен быть импортирован
    const importLines = src.split("\n").filter((line) => line.trim().startsWith("import") || line.trim().startsWith("require"));
    expect(importLines.join("\n")).not.toContain("pi-confinement-core");
    expect(src).not.toMatch(/from ["']pi-confinement-core["']/);
  });
});

// ---------------------------------------------------------------------------
// Конфигурационные форки (проверяется содержимое файла/флага)
// ---------------------------------------------------------------------------

describe("fork: SYNC флаг доступен — Config", () => {
  it("SYNC_FLAG = \"director-sync\" определён в tool.ts и импортирован в index.ts", () => {
    const toolSrc = readFileSync(new URL("../src/tool.ts", import.meta.url), "utf-8");
    expect(toolSrc).toContain('SYNC_FLAG = "director-sync"');
    const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
    expect(indexSrc).toContain("SYNC_FLAG");
    expect(indexSrc).toContain('from "./tool.ts"');
  });
});
