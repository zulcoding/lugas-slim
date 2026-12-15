/**
 * Performance budget gate (M5-007; M6R1-001 fail-closed; M6R2 integrity).
 *
 * Validates that current benchmark results meet accepted thresholds.
 * Four levels: release-blocking, alert, below-target(alerting), target met.
 *
 * Integrity contract (M6R2 #279/#280/#282):
 * - Only `framework === "lugas"` samples are gated — raw Bun samples are
 *   never merged into the framework median.
 * - Every required sample value must be finite and positive; sample counts
 *   must reach the recorded run count for the scenario source.
 * - Plain archives that exist but lack a required scenario FAIL even in
 *   development mode. Total archive absence is SKIP in dev mode only.
 * - `--release` mode: every archive must exist and bind to the current
 *   candidate (archive env.commit === package source / HEAD) and this
 *   machine's platform/arch — recorded by every runner (M6R6.1 #311) and
 *   enforced here. Client bundle archives carry their own
 *   `lugas-client-benchmark-v2` binding (commit + platform/arch); legacy
 *   unbound client archives are never used. Anything missing or stale FAILs.
 * - PASS is printed only when every scenario was actually compared (release
 *   mode) or compared with zero failures otherwise.
 * - `--defer-perf` (release mode only, ODR-0020): records an explicit
 *   performance-gate DEFERRAL in the release evidence instead of evaluating
 *   budgets. Requires LUGAS_PERF_DEFERRAL_REF to name the authorizing owner
 *   decision; without it the flag is rejected. Deferral is never a pass: the
 *   evidence carries `perfGate: "deferred"`, null measurements, and no
 *   measurement is recorded that a loaded host would invalidate.
 */
import { CANDIDATE_VERSION } from "./release/candidate-version";
import { execSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const BASELINES_PATH = resolve(ROOT, "benchmarks", "baselines", "m5-accepted.json");
const RESULTS_DIR = resolve(ROOT, "benchmarks", "results");

const RELEASE_MODE = process.argv.includes("--release");
const DEFER_PERF = process.argv.includes("--defer-perf");
/**
 * M6R5 two-identity model:
 *  - attestationCommit: HEAD where the gate runs (this checkout).
 *  - packageSourceCommit: the tree the beta package was built from, pinned
 *    explicitly via --package-source-sha (or LUGAS_PACKAGE_SOURCE_SHA).
 * Evidence records BOTH; equality is not required (a release pipeline
 * attests a source commit from a later attestation checkout).
 */
function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const PACKAGE_SOURCE_SHA =
  argValue("--package-source-sha") ?? process.env.LUGAS_PACKAGE_SOURCE_SHA ?? null;
const DEFERRAL_REF = process.env.LUGAS_PERF_DEFERRAL_REF ?? null;
/** Expected independent runs per archived sample set, matching the runners. */
const EXPECTED_RUNS = 5;

// Canonical mapping: baseline scenario ID → results file + identifiers to filter.
const SCENARIO_SOURCE: Record<
  string,
  { file: string; scenarioField?: string; format: "plain" | "validated" }
> = {
  "plain-static": { file: resolve(RESULTS_DIR, "m5-plain", "results.json"), scenarioField: "plain-static", format: "plain" },
  "plain-json": { file: resolve(RESULTS_DIR, "m5-plain", "results.json"), scenarioField: "plain-json", format: "plain" },
  "validated-post": { file: resolve(RESULTS_DIR, "m5-validated", "results.json"), format: "validated" },
};

interface Thresholds {
  [scenario: string]: {
    releaseBlockMinRps: number;
    alertMinRps: number;
    targetRps: number;
  };
}

interface Baselines {
  version: number;
  // #478: cpuModel is present in the committed baselines file and is now
  // compared (as an alert) — the type previously omitted it.
  environment: { bunVersion?: string; platform?: string; arch?: string; cpuModel?: string };
  thresholds: Thresholds;
  typecheckBudgetMs: number;
  clientBundleMaxBytes: number;
}

interface ArchiveEnv {
  bunVersion?: string;
  commit?: string;
  platform?: string;
  arch?: string;
  cpuModel?: string;
  loadAverageBefore?: number[];
  loadAverageAfter?: number[];
}

type Sample = { rps: number; p50us: number; p95us: number; p99us: number };

function loadBaselines(): Baselines {
  if (!existsSync(BASELINES_PATH)) {
    console.error("baselines file not found:", BASELINES_PATH);
    process.exit(1);
  }
  return JSON.parse(readFileSync(BASELINES_PATH, "utf8"));
}

function headCommit(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: ROOT, stdout: "pipe", stderr: "ignore",
  });
  return proc.exitCode === 0 ? new TextDecoder().decode(proc.stdout).trim() : "";
}

/**
 * Loads Lugas-only samples plus archive environment for one baseline scenario.
 * Returns { status: "no-archive" } when the results file does not exist,
 * { status: "no-scenario" } when the file exists without this scenario,
 * or the lugas samples and env on success.
 */
function findResults(
  scenario: string,
): { status: "no-archive" } | { status: "no-scenario" } | { status: "ok"; samples: Sample[]; rawComparatorSamples: Sample[]; env: ArchiveEnv } {
  const source = SCENARIO_SOURCE[scenario];
  if (source === undefined || !existsSync(source.file)) return { status: "no-archive" };
  const data = JSON.parse(readFileSync(source.file, "utf8")) as {
    env?: ArchiveEnv;
    results?: { scenario: string; framework: string; samples: Sample[] }[];
    raw?: Sample[];
    lugas?: Sample[];
  };
  if (source.format === "plain") {
    if (!Array.isArray(data.results)) return { status: "no-scenario" };
    // GATE THE FRAMEWORK, NOT THE COMPARATOR: framework === "lugas" only (#279).
    const matching = data.results.filter(
      (r) => r.scenario === source.scenarioField && r.framework === "lugas",
    );
    if (matching.length === 0 || matching.every((m) => !Array.isArray(m.samples))) {
      return { status: "no-scenario" };
    }
    // Keep the raw-Bun comparator of the SAME scenario for overhead reporting.
    const rawComparator = data.results.find(
      (r) => r.scenario === source.scenarioField && r.framework === "raw-bun",
    );
    return {
      status: "ok",
      samples: matching.flatMap((m) => m.samples),
      rawComparatorSamples: Array.isArray(rawComparator?.samples) ? rawComparator!.samples : [],
      env: data.env ?? {},
    };
  }
  // Validated format: separate top-level arrays per framework.
  if (!Array.isArray(data.lugas)) return { status: "no-scenario" };
  return {
    status: "ok",
    samples: data.lugas,
    rawComparatorSamples: Array.isArray(data.raw) ? data.raw : [],
    env: data.env ?? {},
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function finitePositive(s: Sample): boolean {
  return (
    Number.isFinite(s.rps) && s.rps > 0 &&
    Number.isFinite(s.p50us) && s.p50us > 0 &&
    Number.isFinite(s.p95us) && s.p95us > 0 &&
    Number.isFinite(s.p99us) && s.p99us > 0
  );
}

function main() {
  const baselines = loadBaselines();
  let failures = 0;
  let alerts = 0;
  let skippedScenarios = 0;
  /** Measured medians per scenario, recorded for machine-readable evidence (M6R4). */
  const lastMedians: Record<string, number> = {};
  /** Raw-Bun comparator medians (per-scenario overhead denominators, M6R5). */
  const lastRawMedians: Record<string, number> = {};
  let lastTypecheckMs: number | null = null;
  let lastBundleBytes: number | null = null;
  /** Plain-archive environment, recorded into release evidence for audit (M6R6.1). */
  let lastPlainEnv: ArchiveEnv | null = null;

  // Release runs are evidence runs: the smoke-only archive-suppression flag
  // must never leak into a release execution (#M6R3).
  if (RELEASE_MODE && process.env.LUGAS_BENCH_NO_ARCHIVE === "1") {
    console.error("✗ LUGAS_BENCH_NO_ARCHIVE=1 is invalid in --release mode — release runs must archive evidence");
    process.exit(1);
  }

  // ODR-0020 deferral: explicit, referenced, and never a pass. The deferral
  // exists only in release mode and must name the owner decision authorizing
  // it; the evidence binds the candidate (commits + rehearsal tarball hash)
  // while every budget-derived measurement stays null.
  if (DEFER_PERF) {
    if (!RELEASE_MODE) {
      console.error("✗ --defer-perf is only valid with --release — there is nothing to defer in development mode");
      process.exit(1);
    }
    if (DEFERRAL_REF === null || DEFERRAL_REF.length === 0) {
      console.error("✗ --defer-perf requires LUGAS_PERF_DEFERRAL_REF — a deferral must name the owner decision that authorizes it");
      process.exit(1);
    }
    console.log(`=== Performance Budget Check (RELEASE MODE — DEFERRED) ===\n`);
    console.log(`Performance gate DEFERRED by ${DEFERRAL_REF}: budgets not evaluated, no measurement recorded.`);
    const tgz = resolve(ROOT, "docs", "releases", "beta", `lugas-${CANDIDATE_VERSION}.tgz`);
    if (!existsSync(tgz)) {
      console.error(`✗ deferred evidence requires the rehearsal tarball: ${tgz} — run 'bun run release:package:rehearse' first`);
      process.exit(1);
    }
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const tarballHash = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    const evidence = {
      format: "lugas-release-evidence-v2",
      packageSourceCommit: PACKAGE_SOURCE_SHA,
      attestationCommit: headCommit() || null,
      measuredAt: new Date().toISOString(),
      bunVersion: process.versions.bun,
      perfGate: "deferred" as const,
      deferralRef: DEFERRAL_REF,
      plainStaticRps: null,
      plainJsonRps: null,
      validatedPostRps: null,
      typecheckMs: null,
      clientBundleBytes: null,
      tarballSha256: tarballHash,
      rawBunPlainStaticRps: null,
      rawBunValidatedPostRps: null,
      environment: null,
      loadAverage: null,
      blockingFailures: 0,
      alerts: 0,
    };
    mkdirSync(resolve(ROOT, "docs", "releases", "beta"), { recursive: true });
    writeFileSync(
      resolve(ROOT, "docs", "releases", "beta", "release-evidence.json"),
      JSON.stringify(evidence, null, 2) + "\n",
    );
    console.log(`DEFERRED: 0 blocking failure(s), 0 alert(s) — gate not executed, not passed (${DEFERRAL_REF})`);
    console.log(`Release evidence written to docs/releases/beta/release-evidence.json`);
    return;
  }

  console.log(`=== Performance Budget Check ${RELEASE_MODE ? "(RELEASE MODE)" : "(development mode)"} ===\n`);
  console.log(`Baseline version: ${baselines.version}`);
  console.log(`Client bundle max: ${baselines.clientBundleMaxBytes}B\n`);

  // Dev-mode boundary (#280): once ANY required archive exists, evidence is
  // expected to be complete — further missing files/scenarios are failures,
  // not skips. Total absence remains a dev-mode SKIP.
  const anyArchiveExists = Object.values(SCENARIO_SOURCE).some((src) => existsSync(src.file));
  const head = RELEASE_MODE ? headCommit() : "";

  for (const [scenario, threshold] of Object.entries(baselines.thresholds)) {
    const found = findResults(scenario);

    if (found.status !== "ok") {
      if (RELEASE_MODE) {
        console.error(
          `✗ ${scenario}: required benchmark evidence missing (${found.status === "no-archive" ? "no archive" : "scenario absent"}) — release mode fails closed`,
        );
        failures++;
      } else if (found.status === "no-archive" && !anyArchiveExists) {
        console.log(`→ ${scenario}: no results archive yet — skipped (dev mode; archives absent entirely)`);
        skippedScenarios++;
      } else {
        // Partial evidence present but this scenario missing → FAIL in any mode (#280).
        console.error(`✗ ${scenario}: inconsistent evidence — archive set present without this scenario's lugas samples (${found.status})`);
        failures++;
      }
      continue;
    }

    const { samples, env, rawComparatorSamples } = found;
    if (rawComparatorSamples.length > 0) {
      lastRawMedians[scenario] = median(rawComparatorSamples.map((x) => x.rps));
    }

    if (samples.length < EXPECTED_RUNS) {
      console.error(`✗ ${scenario}: ${samples.length} lugas sample(s) < expected ${EXPECTED_RUNS} runs`);
      failures++;
      continue;
    }
    const badSamples = samples.filter((s) => !finitePositive(s));
    if (badSamples.length > 0) {
      console.error(`✗ ${scenario}: ${badSamples.length} non-finite/non-positive sample value(s)`);
      failures++;
      continue;
    }

    // Candidate binding (M6R2 #280; M6R5 two-identity): archives must be
    // bound to the package source tree when pinned, else to attestation HEAD.
    if (RELEASE_MODE) {
      const requiredCommit = PACKAGE_SOURCE_SHA ?? head;
      if (!env.commit || !requiredCommit || env.commit !== requiredCommit) {
        console.error(`✗ ${scenario}: archive commit ${env.commit ?? "(none)"} ≠ package source ${requiredCommit || "(unknown)"} — stale evidence`);
        failures++;
        continue;
      }
      // #478: budgets are calibrated on the BASELINE host recorded in
      // m5-accepted.json, so evidence produced by a different runtime is not
      // comparable. The previous check compared the archive to the *running*
      // Bun, which only caught runner drift — a foreign-Bun archive passed as
      // long as the gate ran on a third Bun. Compare to the baseline instead.
      const baselineBun = baselines.environment?.bunVersion;
      if (baselineBun) {
        if (!env.bunVersion) {
          console.error(
            `✗ ${scenario}: archive records no bunVersion — budgets are calibrated on Bun ${baselineBun}; unbound evidence is not comparable`,
          );
          failures++;
          continue;
        }
        if (env.bunVersion !== baselineBun) {
          console.error(
            `✗ ${scenario}: archive bun ${env.bunVersion} ≠ baseline bun ${baselineBun} — budgets are host-relative to the baseline runtime (docs/performance-gates.md); re-measure on the baseline or record an owner-authorized deviation`,
          );
          failures++;
          continue;
        }
      }
      // #478: cpuModel is recorded for audit. Budgets are host-relative, so a
      // differing CPU is an alert, not a silent pass. Making it a failure
      // needs an explicit owner decision (it would forbid any second host).
      const baselineCpu = baselines.environment?.cpuModel;
      if (baselineCpu && env.cpuModel && env.cpuModel !== baselineCpu) {
        console.warn(
          `⚠ ${scenario}: archive cpu "${env.cpuModel}" ≠ baseline cpu "${baselineCpu}" — budgets are calibrated on the baseline host`,
        );
        alerts++;
      }
      // M6R6.1 #311: enforce the platform/arch binding the header contract
      // claims. Archives that do not record (or disagree with) this machine's
      // platform/arch are cross-machine or pre-binding evidence.
      if (env.platform !== process.platform || env.arch !== process.arch) {
        console.error(
          `✗ ${scenario}: archive environment ${env.platform ?? "?"}/${env.arch ?? "?"} ≠ this host ${process.platform}/${process.arch} — cross-machine evidence`,
        );
        failures++;
        continue;
      }
      if (scenario === "plain-static") lastPlainEnv = env;
    }

    const medianRps = median(samples.map((s) => s.rps));
    lastMedians[scenario] = medianRps;

    // Four-branch classification (#282): a result above alert but below
    // target is explicitly reported as missed, never as ≥ target.
    if (medianRps < threshold.releaseBlockMinRps) {
      console.error(`✗ ${scenario}: ${medianRps} rps < release block minimum ${threshold.releaseBlockMinRps} rps`);
      failures++;
    } else if (medianRps < threshold.alertMinRps) {
      console.warn(`⚠ ${scenario}: ${medianRps} rps < alert threshold ${threshold.alertMinRps} rps`);
      alerts++;
    } else if (medianRps < threshold.targetRps) {
      console.warn(`△ ${scenario}: ${medianRps} rps — meets alert floor but BELOW target ${threshold.targetRps} rps`);
      alerts++;
    } else {
      console.log(`✓ ${scenario}: ${medianRps} rps ≥ target ${threshold.targetRps} rps`);
    }
  }

  // Client bundle size check — mandatory in release mode (#282).
  // M6R6.1 #311: the client archive must carry the `lugas-client-benchmark-v2`
  // binding. Legacy/unbound archives are NEVER used (their bytes could be
  // leftovers from an older candidate); in release mode their presence FAILs.
  const bundleResultsPath = existsSync(resolve(RESULTS_DIR, "m5-client-types", "smoke.json"))
    ? resolve(RESULTS_DIR, "m5-client-types", "smoke.json")
    : resolve(RESULTS_DIR, "m5-client-types", "results.json");
  if (existsSync(bundleResultsPath)) {
    const client = JSON.parse(readFileSync(bundleResultsPath, "utf8")) as {
      format?: string;
      env?: ArchiveEnv;
      bundle?: { rawBytes?: number };
    };
    if (client.format !== "lugas-client-benchmark-v2") {
      if (RELEASE_MODE) {
        console.error(
          "✗ client bundle evidence has no candidate binding (legacy format) — re-run scripts/benchmark-client-types.ts",
        );
        failures++;
      } else {
        console.log("→ client bundle: legacy unbound archive ignored (dev mode) — re-run scripts/benchmark-client-types.ts for evidence");
      }
    } else {
      const rawBytes = client.bundle?.rawBytes;
      if (typeof rawBytes !== "number" || !Number.isFinite(rawBytes) || rawBytes <= 0) {
        console.error(`✗ client bundle: invalid rawBytes ${String(rawBytes)}`);
        failures++;
      } else if (RELEASE_MODE) {
        const requiredCommit = PACKAGE_SOURCE_SHA ?? head;
        if (!client.env?.commit || !requiredCommit || client.env.commit !== requiredCommit) {
          console.error(`✗ client bundle: archive commit ${client.env?.commit ?? "(none)"} ≠ package source ${requiredCommit || "(unknown)"} — stale evidence`);
          failures++;
        } else if (client.env.platform !== process.platform || client.env.arch !== process.arch) {
          console.error(`✗ client bundle: archive environment ${client.env.platform ?? "?"}/${client.env.arch ?? "?"} ≠ this host ${process.platform}/${process.arch} — cross-machine evidence`);
          failures++;
        } else if (baselines.environment?.bunVersion && client.env.bunVersion !== baselines.environment.bunVersion) {
          // #478: same baseline-runtime binding as the throughput archives —
          // bundle bytes are toolchain-dependent, so a foreign Bun's build is
          // not comparable to the calibrated cap.
          console.error(`✗ client bundle: archive bun ${client.env.bunVersion ?? "(none)"} ≠ baseline bun ${baselines.environment.bunVersion} — budgets are host-relative to the baseline runtime`);
          failures++;
        } else if (rawBytes > baselines.clientBundleMaxBytes) {
          console.error(`✗ client bundle: ${rawBytes}B > max ${baselines.clientBundleMaxBytes}B`);
          failures++;
        } else {
          lastBundleBytes = rawBytes;
          console.log(`✓ client bundle: ${rawBytes}B ≤ ${baselines.clientBundleMaxBytes}B (bound to package source)`);
        }
      } else {
        if (rawBytes > baselines.clientBundleMaxBytes) {
          console.error(`✗ client bundle: ${rawBytes}B > max ${baselines.clientBundleMaxBytes}B`);
          failures++;
        } else {
          lastBundleBytes = rawBytes;
          console.log(`✓ client bundle: ${rawBytes}B ≤ ${baselines.clientBundleMaxBytes}B`);
        }
      }
    }
  } else if (RELEASE_MODE) {
    console.error("✗ client bundle evidence missing (benchmarks/results/m5-client-types/smoke.json or results.json)");
    failures++;
  }

  // Typecheck budget — measured, not just printed (#282). Executed whenever
  // any scenario evidence was evaluated or in release mode.
  if (skippedScenarios < Object.keys(baselines.thresholds).length || RELEASE_MODE) {
    // Windows installs the binary as `tsc.cmd` (npm/bun with PATHEXT); the
    // extensionless path never exists there, so this check would fail closed
    // on every Windows release run for the wrong reason. Resolve the actual
    // executable per platform (2026-12-03, caught by the Windows matrix cell).
    const tscCandidates =
      process.platform === "win32"
        ? ["tsc.cmd", "tsc.exe", "tsc"]
        : ["tsc"];
    const tscBin = tscCandidates
      .map((name) => resolve(ROOT, "node_modules", ".bin", name))
      .find((p) => existsSync(p));
    if (tscBin === undefined) {
      if (RELEASE_MODE) {
        // Fail closed: a release gate that never measured the typecheck
        // budget must not print PASS (#M6R3).
        console.error("✗ typecheck budget UNEXECUTED in --release mode (TypeScript binary unavailable)");
        failures++;
      } else {
        console.log(`→ typecheck budget: UNEXECUTED (TypeScript binary unavailable)`);
      }
    } else {
    const start = performance.now();
    const tsc = Bun.spawnSync([tscBin, "--noEmit"], {
      cwd: ROOT, stdout: "pipe", stderr: "pipe",
    });
    const elapsedMs = Math.round(performance.now() - start);
    if (tsc.exitCode !== 0) {
      console.error(`✗ typecheck failed during budget measurement (${elapsedMs}ms)`);
      failures++;
    } else if (elapsedMs > baselines.typecheckBudgetMs) {
      console.error(`✗ typecheck ${elapsedMs}ms > budget ${baselines.typecheckBudgetMs}ms`);
      failures++;
    } else {
      lastTypecheckMs = elapsedMs;
      console.log(`✓ typecheck ${elapsedMs}ms ≤ budget ${baselines.typecheckBudgetMs}ms`);
    }
    }
  }

  // Verdict protocol (M6R2 #280): SKIP wording reserved for dev-mode total
  // absence; PASS only when something was actually compared and zero failures.
  if (failures > 0) {
    console.log(`\nFAIL: ${failures} blocking failure(s), ${alerts} alert(s)`);
    process.exit(1);
  }
  if (skippedScenarios === Object.keys(baselines.thresholds).length) {
    console.log(`\nSKIP: no results archives present (dev mode) — gate not executed, not passed`);
    return;
  }
  console.log(`\nPASS: ${failures} blocking failure(s), ${alerts} alert(s)`);

  // Machine-readable release evidence (M6R4): the packet builder consumes
  // this file instead of narrative defaults. Written only in release mode on
  // success — the packet builder fails closed without it.
  if (RELEASE_MODE) {
    let tarballHash: string | null = null;
    const tgz = resolve(ROOT, "docs", "releases", "beta", `lugas-${CANDIDATE_VERSION}.tgz`);
    if (existsSync(tgz)) {
      const { createHash } = require("node:crypto") as typeof import("node:crypto");
      tarballHash = createHash("sha256").update(readFileSync(tgz)).digest("hex");
    }

    const evidence = {
      format: "lugas-release-evidence-v2",
      packageSourceCommit: PACKAGE_SOURCE_SHA,
      attestationCommit: head || null,
      measuredAt: new Date().toISOString(),
      bunVersion: process.versions.bun,
      plainStaticRps: lastMedians["plain-static"] ?? null,
      plainJsonRps: lastMedians["plain-json"] ?? null,
      validatedPostRps: lastMedians["validated-post"] ?? null,
      typecheckMs: lastTypecheckMs,
      clientBundleBytes: lastBundleBytes,
      tarballSha256: tarballHash,
      rawBunPlainStaticRps: lastRawMedians["plain-static"] ?? null,
      rawBunValidatedPostRps: lastRawMedians["validated-post"] ?? null,
      // M6R6.1 #311: machine conditions of the measured run, recorded for
      // audit instead of a narrative "quiet host" claim.
      environment: lastPlainEnv === null ? null : {
        platform: lastPlainEnv.platform ?? null,
        arch: lastPlainEnv.arch ?? null,
        cpuModel: lastPlainEnv.cpuModel ?? null,
        bunVersion: lastPlainEnv.bunVersion ?? null,
      },
      loadAverage: lastPlainEnv?.loadAverageBefore && lastPlainEnv?.loadAverageAfter ? {
        before: lastPlainEnv.loadAverageBefore,
        after: lastPlainEnv.loadAverageAfter,
      } : null,
      blockingFailures: failures,
      alerts,
    };
    mkdirSync(resolve(ROOT, "docs", "releases", "beta"), { recursive: true });
    // Attested-evidence guard (2026-12-03): this write silently replaced the
    // COMMITTED attestation file during an unrelated release-mode run — the
    // new file described the running HEAD instead of the attested commit, and
    // nothing forced anyone to re-check SHA256SUMS before publishing. Refuse
    // unless the existing file already belongs to this attestation, or the
    // run explicitly asks to replace an attested set.
    const evidenceOutPath = resolve(ROOT, "docs", "releases", "beta", "release-evidence.json");
    if (existsSync(evidenceOutPath) && process.env.LUGAS_PERF_REPLACE_ATTESTED !== "1") {
      let previousAttestation: string | null = null;
      try {
        const previous = JSON.parse(readFileSync(evidenceOutPath, "utf8")) as { attestationCommit?: string | null };
        previousAttestation = previous.attestationCommit ?? null;
      } catch {
        previousAttestation = null;
      }
      const nowAttestation = evidence.attestationCommit ?? null;
      if (previousAttestation !== null && previousAttestation !== nowAttestation) {
        console.error(
          `✗ refusing to overwrite attested release evidence: file records attestationCommit ${previousAttestation}, this run would write ${nowAttestation ?? "(none)"}.\n` +
          `  That file is part of the committed attested set (docs/releases/beta/SHA256SUMS).\n` +
          `  Run the gate on the attested commit, re-run the rehearsal + packet builder to mint a new set,\n` +
          `  or set LUGAS_PERF_REPLACE_ATTESTED=1 to replace it deliberately.`,
        );
        process.exit(1);
      }
    }
    writeFileSync(
      evidenceOutPath,
      JSON.stringify(evidence, null, 2) + "\n",
    );
    console.log(`Release evidence written to docs/releases/beta/release-evidence.json`);
  }
}

main();
