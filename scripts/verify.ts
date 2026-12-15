#!/usr/bin/env bun

import { resolve } from "node:path";
import { checkBunVersion } from "./check-bun-version";
import { resolvePerfGatePlan } from "./perf-gate-plan";
import { CONSUMER_TIMEOUT_MS, mainTestCommand } from "./consumer-gate";
import { resolveEvidenceStatus } from "./evidence-gate";

type CheckResult = { name: string; status: "PASS" | "FAIL" | "SKIP" | "INCONCLUSIVE"; output: string };

// CA-26: typecheck goes through `bun x` (no bunx binary assumption — some
// installs ship only `bun`), and the subprocess-heavy consumer suites run
// in their own fail-closed gate with an explicit timeout instead of
// flaking against Bun's 5000ms default inside the fast test run. The
// consumers check routes through `verify:consumers` (not the raw bun test
// command) so its existsSync guard fails closed on a missing/renamed
// suite — positional bun test filters are OR-ed and would pass on 3 of 4.
const checks: readonly (readonly [string, readonly string[]])[] = [
  ["build", ["bun", "run", "build"]],
  ["typecheck", ["bun", "x", "tsc", "--noEmit"]],
  ["test", mainTestCommand()],
  ["consumers", ["bun", "run", "verify:consumers"]],
];

function help(): void {
  console.log(`Usage: bun run verify [--help]

Runs named checks:
  build      bun run build
  typecheck  bun x tsc --noEmit
  test       bun test (excluding consumer subprocess suites, CA-26)
  consumers  bun run verify:consumers (consumer suites, --timeout ${CONSUMER_TIMEOUT_MS})
  evidence   bun run scripts/release/check-evidence-consistency.ts (#451 S3)
  docs       bun run scripts/verify-okf.ts (skipped until M0-005)
  diff       git diff --check`);
}

async function run(name: string, command: readonly string[]): Promise<CheckResult> {
  const proc = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exit = await proc.exited;
  const output = `${stdout}${stderr}`.trim();
  return { name, status: exit === 0 ? "PASS" : "FAIL", output };
}

async function main(): Promise<number> {
  if (Bun.argv.includes("--help")) { help(); return 0; }
  checkBunVersion();
  console.log("== bun-version ==\nPASS\n");
  const results: CheckResult[] = [];
  for (const [name, command] of checks) {
    console.log(`== ${name} ==`);
    const result = await run(name, command);
    results.push(result);
    console.log(`${result.status}: ${result.output || "(no output)"}`);
  }
  // #451 S3: recorded release evidence must agree with itself (candidate
  // version, manifests, support claims, source identity, digests, phase).
  // Local files only, no registry lookup. INCONCLUSIVE (shallow clone, tree
  // not object-verified) stays INCONCLUSIVE in dev/CI verify and FAILs
  // release-mode verify — it is never rendered as PASS (Dot gate PR #5).
  const evidenceProc = Bun.spawn(
    ["bun", "run", `${import.meta.dir}/release/check-evidence-consistency.ts`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [evidenceOut, evidenceErr] = await Promise.all([
    new Response(evidenceProc.stdout).text(),
    new Response(evidenceProc.stderr).text(),
  ]);
  const evidenceExit = await evidenceProc.exited;
  const evidenceOutput = `${evidenceOut}${evidenceErr}`.trim();
  const evidenceStatus = resolveEvidenceStatus({
    exitCode: evidenceExit,
    output: evidenceOutput,
    release: process.env.LUGAS_PERF_RELEASE === "1",
  });
  results.push({ name: "evidence", status: evidenceStatus, output: evidenceOutput });
  console.log(`== evidence ==\n${evidenceStatus}: ${evidenceOutput || "(no output)"}`);

  const docsPath = `${import.meta.dir}/verify-okf.ts`;
  if (await Bun.file(docsPath).exists()) {
    const result = await run("docs", ["bun", "run", docsPath]);
    results.push(result);
    console.log(`== docs ==\n${result.status}: ${result.output || "(no output)"}`);
  } else {
    const result = { name: "docs", status: "SKIP" as const, output: "scripts/verify-okf.ts not present — introduced by M0-005" };
    results.push(result);
    console.log(`== docs ==\nSKIP: ${result.output}`);
  }
  const diff = await run("diff", ["git", "diff", "--check"]);
  results.push(diff);
  console.log(`== diff ==\n${diff.status}: ${diff.output || "(no output)"}`);

  // Agent-facing docs freshness (M10-001): llms.txt and llms-full.txt/SKILL.md
  // are generated artifacts whose generators self-check. A stale agent surface
  // fails the gate — the beta.4 release shipped a stale llms.txt unnoticed
  // because these checks were wired nowhere.
  const agentDocChecks = [
    ["agent-docs-llms", ["bun", "run", `${import.meta.dir}/generate-llms.ts`, "--check"]],
    ["agent-docs-full", ["bun", "run", `${import.meta.dir}/generate-agent-docs.ts`, "--check"]],
  ] as const;
  for (const [name, command] of agentDocChecks) {
    const result = await run(name, command);
    results.push(result);
    console.log(`== ${name} ==\n${result.status}: ${result.output || "(no output)"}`);
  }

  // Performance gate (M6R1-001, M6R2 #282): release verification
  // (LUGAS_PERF_RELEASE=1, set by release tooling) invokes the checker
  // UNCONDITIONALLY — the checker itself fails closed on missing or stale
  // evidence in --release mode, so skipping here would weaken that contract
  // (the release skip hole, CA-13). Development mode skips only when no
  // benchmark archive exists at all.
  const perfGatePath = `${import.meta.dir}/check-performance-budget.ts`;
  const plainResultsPath = resolve(import.meta.dir, "..", "benchmarks", "results", "m5-plain", "results.json");
  const plan = resolvePerfGatePlan({
    release: process.env.LUGAS_PERF_RELEASE === "1",
    hasPlainArchive: await Bun.file(plainResultsPath).exists(),
    deferred: process.env.LUGAS_PERF_DEFERRED === "1",
  });
  if (plan.run) {
    const perfResult = await run("perf-gate", ["bun", "run", perfGatePath, ...plan.argv]);
    results.push(perfResult);
    console.log(`== perf-gate ==\n${perfResult.status}: ${perfResult.output || "(no output)"}`);
  } else {
    const perfResult = { name: "perf-gate", status: "SKIP" as const, output: plan.skipReason };
    results.push(perfResult);
    console.log(`== perf-gate ==\nSKIP: ${perfResult.output}`);
  }

  return results.some((result) => result.status === "FAIL") ? 1 : 0;
}

process.exit(await main());
