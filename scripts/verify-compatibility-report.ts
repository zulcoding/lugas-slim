/**
 * Compatibility statement verifier (M6-006; hardened M6-006-EH #294).
 *
 * Guards docs/compatibility.md against drift from reality using STRUCTURED
 * data, not string matching:
 *
 * 1. Workflow matrix: parsed with Bun.YAML; each (os, bun) combination must
 *    map to a declared green cell in the doc's runtime table.
 * 2. Doc table: rows are parsed into cells; every declared combination gets
 *    its own pass-mark binding — extra doc rows for undeclared combos FAIL.
 * 3. Versions: TypeScript and validator versions in the doc must equal the
 *    lockfile-resolved versions from bun.lock (no hard-coded pins here).
 * 4. Bun claims: broad-semver patterns (^, ~, >=, .x, ≥) applied to a Bun
 *    version in the doc are rejected; exact patches only.
 * 5. OS→platform mapping: derived from runner image names with NO silent
 *    fallback — an unknown runner value FAILs rather than meaning Windows.
 *
 * Exit 1 on any mismatch. Deterministic: reads only committed files.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
let failures = 0;

function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "✓" : "✗"} ${name}: ${detail}`);
  if (!ok) failures++;
}

interface WorkflowFile {
  jobs?: {
    test?: {
      strategy?: { matrix?: { os?: string[]; bun?: string[] } };
      steps?: Array<{ run?: string }>;
    };
  };
}

/** Parses a runtime-table row into cells (trim + drop empties). */
function parseRow(line: string): string[] {
  return line.split("|").map((c) => c.trim()).filter((c) => c !== "");
}

function lockResolved(lockText: string, name: string): string | undefined {
  const escaped = name.replace(/\//g, "\\/");
  const m = lockText.match(new RegExp(`"${escaped}":\\s*\\["${escaped}@([^"]+)"`));
  return m?.[1];
}

function main() {
  const doc = readFileSync(resolve(ROOT, "docs", "compatibility.md"), "utf8");
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const lock = readFileSync(resolve(ROOT, "bun.lock"), "utf8");
  const workflowRaw = readFileSync(
    resolve(ROOT, ".github", "workflows", "compatibility.yml"),
    "utf8",
  );

  // ------------------------------------------------------------------
  // 1. Structured workflow matrix via Bun.YAML (#294).
  // ------------------------------------------------------------------
  let workflow: WorkflowFile;
  try {
    workflow = Bun.YAML.parse(workflowRaw) as WorkflowFile;
  } catch (error) {
    check("workflow YAML parses", false, String(error));
    process.exit(1);
  }
  const strategy = workflow.jobs?.test?.strategy?.matrix;
  const oses = strategy?.os ?? [];
  const buns = strategy?.bun ?? [];
  check("workflow declares a 3×2 matrix", oses.length === 3 && buns.length === 2, `${oses.length} OS × ${buns.length} Bun`);

  // Runner-image → (platform, documented column) mapping with no silent
  // fallback (#294). #482: two Linux runners now exist, so the mapping must
  // identify the DOC COLUMN, not just the platform — otherwise both Linux
  // cells would validate the same column and the arm64 one would go
  // unchecked. An unknown image still FAILs rather than defaulting.
  const columnOf = (
    runnerOS: string,
  ): { platform: string; arch: "x64" | "arm64"; column: string } | null => {
    if (runnerOS === "ubuntu-latest") return { platform: "linux", arch: "x64", column: "Linux x86-64" };
    if (/^ubuntu-\d/m.test(runnerOS) || runnerOS.includes("arm")) {
      return { platform: "linux", arch: "arm64", column: "Linux arm64" };
    }
    if (runnerOS.startsWith("macos")) return { platform: "macos", arch: "arm64", column: "macOS arm64" };
    if (runnerOS.startsWith("windows")) return { platform: "windows", arch: "x64", column: "Windows x64" };
    return null;
  };
  const mappings = new Map(oses.map((o) => [o, columnOf(o)]));
  check(
    "all runner images map to an explicit platform",
    oses.length > 0 && [...mappings.values()].every((v) => v !== null),
    [...mappings.entries()].map(([k, v]) => `${k}→${v ? `${v.platform}/${v.arch}` : "UNKNOWN"}`).join(", "),
  );
  // Every documented column must be backed by a real matrix cell, and vice
  // versa — a column header with no runner that produces it is drift.
  for (const [runner, mapped] of mappings) {
    if (mapped === null) continue;
    check(
      `doc column "${mapped.column}" backs runner ${runner}`,
      doc.includes(mapped.column),
      "column header",
    );
  }
  const documentedColumns = ["Linux x86-64", "Linux arm64", "macos arm64", "macOS arm64", "Windows x64"];
  for (const col of documentedColumns) {
    if (!doc.includes(col)) continue;
    const backed = [...mappings.values()].some((m) => m?.column === col);
    check(`documented column "${col}" has a matrix cell`, backed, backed ? "backed" : "no runner produces it");
  }
  // (#482) The old arch-header checks named macOS unconditionally; column ↔
  // runner backing is now enforced by the loop above, which is the real
  // invariant. What remains is that a Windows cell must be documented as x64.
  const windowsDocumented = doc.includes("Windows x64");
  check("doc Windows column documents x64 arch", windowsDocumented, "column header");

  // Runner metadata archival step present (#294): exact resolved bun version
  // recorded per cell so "latest patch" has a concrete value in evidence.
  const steps = workflow.jobs?.test?.steps ?? [];
  const archiveStep = steps.find((s) => typeof s.run === "string" && s.run.includes("bun --version"));
  check("workflow archives resolved bun --version per cell", archiveStep !== undefined, archiveStep ? "archival step present" : "missing");

  // CLI tests execute per-cell (#294 finding 4): CLI is spawn/timeout-heavy,
  // exactly where platforms differ.
  const cliStep = steps.find((s) => typeof s.run === "string" && s.run.includes("tests/cli"));
  check("workflow runs tests/cli/ in every matrix cell", cliStep !== undefined, cliStep ? (cliStep.run ?? "").trim().split("\n")[0]! : "missing");

  // ------------------------------------------------------------------
  // 2. Doc table: every workflow combo bound to a specific green cell;
  //    undeclared rows FAIL.
  // ------------------------------------------------------------------
  const lines = doc.split("\n");
  // Header row is the table line starting with "| Server core" that also
  // declares the OS columns (runtime matrix header).
  const headerIdx = lines.findIndex(
    (l) => l.startsWith("| Server core") && l.includes("Linux x86-64"),
  );
  if (headerIdx === -1) {
    check("runtime table exists", false, "Server-core matrix header not found");
    process.exit(1);
  }
  const rawRows = lines
    .slice(headerIdx + 2)
    .filter((l) => l.trim().startsWith("|"))
    .map(parseRow)
    .filter((cells) => cells[0] === "Server core");

  // Columns are resolved from the header by NAME (#482): positional indices
  // broke as soon as the macOS column became arm64 Linux. The header row is
  // the source of truth for which column a runner is validated against.
  const headerCells = parseRow(lines[headerIdx]!);
  const colIndex = (name: string): number => headerCells.findIndex((c) => c === name);
  const declaredBuns = new Set(buns);
  for (const bun of buns) {
    const row = rawRows.find((cells) => {
      const m = cells[1]?.match(/\*\*([^*]+)\*\*/);
      return m?.[1] === bun || cells[1]?.startsWith(`**${bun} `);
    });
    if (!row) {
      check(`doc row for Bun ${bun}`, false, "missing from runtime table");
      continue;
    }
    for (const [osRunner, mapped] of mappings) {
      if (mapped === null) continue;
      const idx = colIndex(mapped.column);
      if (idx === -1) {
        check(`cell ${osRunner}/${bun}`, false, `doc has no "${mapped.column}" column`);
        continue;
      }
      const mark = row[idx];
      check(`cell ${osRunner}/${bun} green`, mark === "✅", mark ?? "(empty)");
    }
  }
  for (const cells of rawRows) {
    const m = cells[1]?.match(/\*\*([^*]+)\*\*/);
    const v = m?.[1];
    if (v && !declaredBuns.has(v)) {
      check(`doc row ${v} matches workflow matrix`, false, `not in [${[...declaredBuns].join(", ")}]`);
    }
  }

  // ------------------------------------------------------------------
  // 3. Exact lock-resolved versions — no hard-coded pins (#294).
  // ------------------------------------------------------------------
  const typescriptLock = lockResolved(lock, "typescript");
  const zodLock = lockResolved(lock, "zod");
  const valibotLock = lockResolved(lock, "valibot");
  const specLock = lockResolved(lock, "@standard-schema/spec");

  check(
    "doc states exact lock-resolved TypeScript",
    typescriptLock !== undefined && doc.includes(typescriptLock),
    typescriptLock ?? "?",
  );
  const rangeZod = pkg.devDependencies?.zod ?? "";
  check(
    "doc states lock-resolved zod",
    zodLock !== undefined && doc.includes(zodLock),
    `${rangeZod} → ${zodLock ?? "?"}`,
  );
  const rangeValibot = pkg.devDependencies?.valibot ?? "";
  check(
    "doc states lock-resolved valibot",
    valibotLock !== undefined && doc.includes(valibotLock),
    `${rangeValibot} → ${valibotLock ?? "?"}`,
  );
  check(
    "doc states Standard Schema contract version",
    specLock !== undefined && doc.includes(specLock),
    specLock ?? "?",
  );

  // ------------------------------------------------------------------
  // 4. Broad-semver Bun claims rejected (widened patterns, #294).
  // ------------------------------------------------------------------
  // Patterns must be Bun-scoped: validator ranges like "^1.4.2" are legal
  // and must not trip the guard. Each pattern either names Bun or is anchored
  // to a bare version token preceded by whitespace/backtick after "Bun".
  const broadPatterns: RegExp[] = [
    /\bBun\s*[≥>=]+\s*1\b/,
    /Bun\s*\^1/,
    /Bun\s*~1/,
    /(?<!Valibot.{0,20})(?<!Zod.{0,20})[\s|`*]\^[1-9]\.4\b(?!\.\d)/,
    /(?<!Valibot.{0,20})[\s|`*]~[1-9]\.4\b(?!\.\d)/,
    /Bun\s+1\.x/,
    /\bbun@?\s?1\.x\b/i,
    /supports Bun 1(?![.]\d)/,
  ];
  const broadHits = broadPatterns.filter((re) => re.test(doc)).length;
  check("no broad semver Bun claims", broadHits === 0, `${broadHits} pattern hit(s)`);

  // "1.4.x" may appear only annotated with "patch"/"latest" (selector usage),
  // never as a standalone support claim.
  const standalone14x = (doc.match(/1\.4\.x/g) ?? []).length;
  const annotated14x = (doc.match(/1\.4\.x[^a-zA-Z]{0,3}(patch|latest)/g) ?? []).length;
  check(
    "'1.4.x' appears only as an annotated selector",
    standalone14x === annotated14x,
    `${standalone14x} occurrence(s), annotated: ${annotated14x}`,
  );

  if (failures > 0) {
    console.error(`\nFAIL: ${failures} compatibility-doc mismatch(es)`);
    process.exit(1);
  }
  console.log("\nverify:compatibility-report PASS");
}

main();
