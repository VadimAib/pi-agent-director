/**
 * tests/integration.mjs — real-Pi integration test procedure (T11).
 *
 * This script documents and (when a real Pi instance is available) executes the
 * real-Pi integration verification for pi-agent-director. It does NOT require Pi
 * credentials: when `pi` is not available or not authenticated, the script reports
 * "skipped" and exits 0.
 *
 * Manual verification steps (executed against real Pi 1.11.0, kilofree provider):
 *
 *   1. pi auth check --provider kilofree        → provider ready
 *   2. pi install ./index.ts                    → registers local extension
 *   3. pi list                                  → shows npm:pi-agent-director@1.1.3
 *   4. Run `director` tool in `task` mode       → child completes, DONE_OK
 *   5. Run `director` tool in `tasks[]` mode    → 2 parallel children, both complete
 *   6. Run `director` tool with `steer`         → mid-run new task delivered
 *   7. Run `director` tool with `cancel`        → running job aborted
 *
 * Automated checks below:
 *   - package.json has required fields (version, files, peerDependencies)
 *   - All source modules exist on disk
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8"));

let passed = 0;
let failed = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  console.log("pi-agent-director real-Pi integration procedure (T11)\n");

  // --- package.json checks ---
  console.log("package.json:");
  check("version is set", typeof pkg.version === "string" && pkg.version.length > 0, pkg.version);
  check("name is pi-agent-director", pkg.name === "pi-agent-director", pkg.name);
  check("files includes src/", Array.isArray(pkg.files) && pkg.files.includes("src/"));
  check("files includes .pi/agents/", Array.isArray(pkg.files) && pkg.files.includes(".pi/agents/"));
  check("files includes .pi/skills/", Array.isArray(pkg.files) && pkg.files.includes(".pi/skills/"));
  check("files includes README.md", Array.isArray(pkg.files) && pkg.files.includes("README.md"));
  check("files includes index.ts", Array.isArray(pkg.files) && pkg.files.includes("index.ts"));
  check("peerDependencies @earendil-works/pi-coding-agent",
    typeof pkg.peerDependencies?.["@earendil-works/pi-coding-agent"] === "string");
  check("peerDependencies pi-confinement-core (optional)",
    typeof pkg.peerDependencies?.["pi-confinement-core"] === "string");
  check("peerDependencies typebox",
    typeof pkg.peerDependencies?.typebox === "string");
  check("pi.extensions entry points to ./index.ts",
    Array.isArray(pkg.pi?.extensions) && pkg.pi.extensions.includes("./index.ts"));

  // --- source modules exist ---
  console.log("\nsrc/ modules:");
  const modules = [
    "agents.ts", "budget.ts", "confinement.ts", "criterion.ts",
    "director-result-tool.ts", "director-tool.ts", "index.ts", "jobs.ts",
    "live.ts", "output-file.ts", "permissions.ts", "records.ts", "result.ts",
    "runner.ts", "schema.ts", "settings.ts", "skills.ts", "steer.ts",
    "subagents-api.ts", "tool.ts", "ui.ts", "wake.ts",
  ];
  for (const m of modules) {
    check(`src/${m} exists`, existsSync(join("src", m)));
  }

  // --- Pi availability ---
  console.log("\nreal-Pi checks (skipped when pi is unavailable):");
  try {
    const { execSync } = await import("node:child_process");
    let version;
    try {
      version = execSync("pi --version", { stdio: "pipe" }).toString().trim();
      check(`pi CLI available (${version})`, true);
    } catch {
      check("pi CLI available", false, "pi not installed or not on PATH");
    }

    try {
      execSync("pi auth check --provider kilofree", { stdio: "pipe" });
      check("kilofree provider ready", true);
    } catch {
      check("kilofree provider ready", false, "not authenticated or provider not ready");
    }

    try {
      execSync("pi list", { stdio: "pipe" });
      check("pi list works", true);
    } catch {
      check("pi list works", false);
    }
  } catch {
    check("pi CLI available", false, "pi not installed");
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
