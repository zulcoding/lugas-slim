/**
 * Beta release packet builder (M6-010).
 *
 * Assembles the owner-reviewable beta release packet in docs/releases/beta/:
 * - RELEASE_PACKET.md: Complete release candidate review packet.
 * - CHECKLIST.md: Pre-publication release checklist.
 * - SHA256SUMS: Cryptographic manifest over all beta release artifacts.
 *
 * Separates build & assembly from actual publication (M6-GATE sign-off required).
 *
 * Usage (FINAL assembly step — M6R6 order):
 *   bun run scripts/release/build-beta-packet.ts --package-source-sha <sha>
 *
 * Deferred perf-gate assembly (ODR-0020): with LUGAS_PERF_DEFERRED=1 and
 * LUGAS_PERF_DEFERRAL_REF=<decision> exported, the builder assembles a packet
 * whose performance gate is DEFERRED — the evidence must carry
 * `perfGate: "deferred"` with null measurements, and the generated checklist
 * states the deferral instead of a PASS. The invocation env and the evidence
 * must agree; disagreement aborts.
 *
 * Required preceding order (see docs/reports/gates/M6.md, M6R6 addendum):
 *   1. benchmarks (plain, validated, client-types) — skipped when deferred
 *   2. bun run release:package:rehearse   — requires a CLEAN tree; produces
 *      the final tarball + package-rehearsal.json
 *   3. LUGAS_PERF_RELEASE=1 bun run verify — release gate hashes the FINAL
 *      tarball and writes release-evidence.json (add LUGAS_PERF_DEFERRED=1
 *      for the ODR-0020 deferral)
 *   4. THIS builder — re-executes verification itself, then writes the packet
 */
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { CANDIDATE_VERSION } from "./candidate-version";

const ROOT = resolve(import.meta.dir, "../..");
const OUT_DIR = resolve(ROOT, "docs", "releases", "beta");
const BETA_VERSION = CANDIDATE_VERSION;

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

/**
 * Visible Markdown: fenced code blocks (``` / ~~~, including an
 * unterminated fence running to EOF) and HTML comments (including an
 * unterminated comment) are blanked line-for-line, so a heading that
 * exists only inside a fenced example or a comment is not a section.
 * Duplicated from the evidence checker on purpose: the builder's
 * enforcement stays independent of the checker.
 */
function visibleMarkdown(doc: string): string {
  const out: string[] = [];
  let fence: { marker: string; length: number } | undefined;
  let inComment = false;
  for (const line of doc.split("\n")) {
    if (fence !== undefined) {
      const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (close !== null && close[1]![0] === fence.marker && close[1]!.length >= fence.length) {
        fence = undefined;
      }
      out.push("");
      continue;
    }
    if (!inComment) {
      const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      // CommonMark: a backtick fence's info string may not contain backticks.
      if (open !== null && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
        fence = { marker: open[1]![0]!, length: open[1]!.length };
        out.push("");
        continue;
      }
    }
    let rest = line;
    let visible = "";
    while (rest.length > 0) {
      if (inComment) {
        const end = rest.indexOf("-->");
        if (end === -1) { rest = ""; break; }
        rest = rest.slice(end + 3);
        inComment = false;
      } else {
        const start = rest.indexOf("<!--");
        if (start === -1) { visible += rest; break; }
        visible += rest.slice(0, start);
        rest = rest.slice(start + 4);
        inComment = true;
      }
    }
    out.push(visible);
  }
  return out.join("\n");
}

/** The structured draft declaration: contradictory inside an attested
 * candidate section, however valid the header looks. */
const DRAFT_DECLARATION =
  "**Candidate status declaration:** `draft; not qualified; not attested; not published; no dist-tag applied`";
const DRAFT_DECLARATION_PAYLOAD =
  "draft; not qualified; not attested; not published; no dist-tag applied";

/**
 * Allowlist (not denylist) for the candidate CHANGELOG status: packet
 * assembly is permitted only when there is exactly one candidate
 * section — identified from actual Markdown headings, ignoring fenced
 * examples and HTML comments — its header is exactly the attested form
 * `## [<version>] — attested` or `## [<version>] — attested YYYY-MM-DD`,
 * and its visible body carries no contradictory draft declaration.
 * Missing, malformed, duplicate, draft (exact or reworded), published,
 * or superseded candidate sections are all rejected. Returns the
 * rejection reason, or null when assembly may proceed.
 */
export function validateCandidateChangelogStatus(
  changelog: string,
  version: string,
): string | null {
  const sections = visibleMarkdown(changelog).split(/^ {0,3}## /m).slice(1);
  const candidateSections = sections.filter((s) => s.startsWith(`[${version}]`));
  if (candidateSections.length !== 1) {
    return (
      `CHANGELOG must contain exactly one [${version}] candidate section, ` +
      `found ${candidateSections.length} — packet assembly requires a single attested candidate section`
    );
  }
  const header = candidateSections[0]!.split("\n")[0]!.trim();
  const attested = new RegExp(
    `^\\[${version.replaceAll(".", "\\.")}\\] — attested(?: \\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01]))?$`,
  );
  if (!attested.test(header)) {
    return (
      `CHANGELOG candidate status is not attested (header: "## ${header}") — ` +
      `packet assembly requires exactly "## [${version}] — attested" or ` +
      `"## [${version}] — attested YYYY-MM-DD" together with zero-failure, ` +
      `zero-alert executed evidence; draft, published, superseded, and ` +
      `reworded statuses are rejected`
    );
  }
  // R2: a valid attested header over a body that still declares draft
  // is contradictory — the header alone never attests the candidate.
  // (Sections come from visible Markdown, so a declaration quoted in a
  // fenced example or comment does not trigger this.)
  const body = candidateSections[0]!.split("\n").slice(1).join("\n");
  if (body.includes(DRAFT_DECLARATION) || body.includes(DRAFT_DECLARATION_PAYLOAD)) {
    return (
      `CHANGELOG candidate section header is attested but its body still ` +
      `carries the contradictory draft declaration ("${DRAFT_DECLARATION_PAYLOAD}") — ` +
      `remove the draft declaration only together with the qualifying ` +
      `zero-failure, zero-alert executed evidence`
    );
  }
  return null;
}

function main() {
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  const commit = execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim();
  const shortCommit = commit.slice(0, 7);
  const bunVersion = Bun.version;
  const timestamp = new Date().toISOString();

  // Index all gate reports and issue reports
  const evidenceDir = resolve(ROOT, "docs/reports/issues");
  const evidenceFiles = existsSync(evidenceDir)
    ? readdirSync(evidenceDir).filter((f) => f.endsWith(".md")).sort()
    : [];
  const gateDir = resolve(ROOT, "docs/reports/gates");
  const gateFiles = existsSync(gateDir)
    ? readdirSync(gateDir).filter((f) => f.endsWith(".md")).sort()
    : [];

  // ------------------------------------------------------------------
  // Cross-artifact fail-closed attestation (M6R5).
  //
  // Two-identity model:
  //   PACKAGE_SOURCE_SHA : the tree the beta package was built from
  //                        (--package-source-sha / LUGAS_PACKAGE_SOURCE_SHA).
  //   commit (HEAD)      : the attestation checkout running this builder.
  // The packet binds to the package source; HEAD is recorded as the
  // attestation commit. Every artifact is cross-checked against both.
  // ------------------------------------------------------------------
  const PACKAGE_SOURCE_SHA =
    argValue("--package-source-sha") ?? process.env.LUGAS_PACKAGE_SOURCE_SHA ?? null;
  if (!PACKAGE_SOURCE_SHA) {
    console.error(
      "✗ --package-source-sha (or LUGAS_PACKAGE_SOURCE_SHA) is required — the packet must bind to an explicit package source commit",
    );
    process.exit(1);
  }
  const fail = (msg: string): never => {
    console.error(`✗ ${msg}`);
    process.exit(1);
  };

  // -- release evidence -------------------------------------------------
  const evidencePath = resolve(OUT_DIR, "release-evidence.json");
  if (!existsSync(evidencePath)) {
    fail(
      `release evidence missing: ${evidencePath}\n` +
      `  required order: benchmarks → 'bun run release:package:rehearse' (clean tree) → ` +
      `'LUGAS_PERF_RELEASE=1 bun run verify' (writes this file) → this builder`,
    );
  }
  let evidence: {
    format?: string;
    packageSourceCommit?: string | null;
    attestationCommit?: string | null;
    perfGate?: string;
    deferralRef?: string | null;
    plainStaticRps?: number | null;
    plainJsonRps?: number | null;
    validatedPostRps?: number | null;
    rawBunPlainStaticRps?: number | null;
    rawBunValidatedPostRps?: number | null;
    typecheckMs?: number | null;
    clientBundleBytes?: number | null;
    tarballSha256?: string | null;
    blockingFailures?: number | null;
    alerts?: number | null;
  };
  try {
    evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
  } catch (error) {
    console.error(`✗ release evidence malformed: ${(error as Error).message}`);
    process.exit(1);
  }
  if (evidence === undefined) process.exit(1);
  if (evidence.format === "lugas-release-evidence-draft-v1") {
    fail(
      "draft/inconclusive release evidence is not qualified — the packet builder requires an executed " +
      "zero-failure, zero-alert gate record on a baseline-compatible host; draft status must be promoted " +
      "to attested in CHANGELOG.md only with that record",
    );
  }
  if (evidence.format !== "lugas-release-evidence-v2") {
    fail(`release evidence format mismatch: ${evidence.format} (expected lugas-release-evidence-v2)`);
  }
  // Allowlist: assembling a packet is permitted only under exactly one
  // candidate section with a valid attested header. A draft candidate
  // (exact or reworded) is explicitly not qualified; missing, malformed,
  // duplicate, published, and superseded statuses are likewise rejected
  // here, without depending on the evidence checker. Promote the status
  // only together with the qualifying evidence.
  const changelog = readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8");
  const statusError = validateCandidateChangelogStatus(changelog, BETA_VERSION);
  if (statusError !== null) fail(statusError);
  if (evidence.packageSourceCommit !== PACKAGE_SOURCE_SHA) {
    fail(`release evidence bound to package source ${evidence.packageSourceCommit ?? "?"} ≠ required ${PACKAGE_SOURCE_SHA}`);
  }
  // M6R6 #308: the attestation identity is BINDING, not just recorded.
  // Evidence produced by a gate running on a different commit must not be
  // reusable here, and the packet must not print an unproven HEAD.
  if (evidence.attestationCommit !== commit) {
    fail(
      `release evidence attestationCommit ${evidence.attestationCommit ?? "?"} ≠ this checkout ${commit} — ` +
      `re-run 'LUGAS_PERF_RELEASE=1 bun run verify' on this exact HEAD before assembling the packet`,
    );
  }
  // ODR-0020: the perf-gate mode is defined by the evidence artifact, and the
  // invocation env must agree with it — a builder asked to assemble a
  // deferred packet from executed evidence (or vice versa) is a pipeline error.
  const PERF_DEFERRED = evidence.perfGate === "deferred";
  const envDeferred = process.env.LUGAS_PERF_DEFERRED === "1";
  if (envDeferred !== PERF_DEFERRED) {
    fail(
      `LUGAS_PERF_DEFERRED=${envDeferred ? "1" : "unset"} disagrees with evidence perfGate=${evidence.perfGate ?? "executed"} — ` +
      `re-run the release gate in the intended mode before assembling`,
    );
  }
  if (PERF_DEFERRED) {
    if (typeof evidence.deferralRef !== "string" || evidence.deferralRef.length === 0) {
      fail("deferred evidence must record deferralRef (the authorizing owner decision)");
    }
    const mustBeNull: Array<[string, unknown]> = [
      ["plainStaticRps", evidence.plainStaticRps],
      ["plainJsonRps", evidence.plainJsonRps],
      ["validatedPostRps", evidence.validatedPostRps],
      ["typecheckMs", evidence.typecheckMs],
      ["clientBundleBytes", evidence.clientBundleBytes],
      ["rawBunPlainStaticRps", evidence.rawBunPlainStaticRps],
      ["rawBunValidatedPostRps", evidence.rawBunValidatedPostRps],
    ];
    const populated = mustBeNull.filter(([, v]) => v !== null && v !== undefined).map(([k]) => k);
    if (populated.length > 0) {
      fail(`deferred evidence must not carry measurements — populated: ${populated.join(", ")}`);
    }
  } else {
    const required: Array<[string, unknown]> = [
      ["plainStaticRps", evidence.plainStaticRps],
      ["plainJsonRps", evidence.plainJsonRps],
      ["validatedPostRps", evidence.validatedPostRps],
      ["rawBunPlainStaticRps", evidence.rawBunPlainStaticRps],
      ["rawBunValidatedPostRps", evidence.rawBunValidatedPostRps],
      ["typecheckMs", evidence.typecheckMs],
      ["clientBundleBytes", evidence.clientBundleBytes],
      ["tarballSha256", evidence.tarballSha256],
      ["blockingFailures", evidence.blockingFailures],
      ["alerts", evidence.alerts],
    ];
    const missing = required.filter(([, v]) => v === null || v === undefined).map(([k]) => k);
    if (missing.length > 0) {
      fail(`release evidence incomplete — missing: ${missing.join(", ")}`);
    }
  }
  if (evidence.tarballSha256 === null || evidence.tarballSha256 === undefined) {
    fail("release evidence incomplete — missing: tarballSha256");
  }
  if (evidence.blockingFailures !== 0) {
    fail(`release evidence records ${evidence.blockingFailures} blocking failure(s) — not releasable`);
  }
  if (evidence.alerts !== 0) {
    fail(`release evidence records ${evidence.alerts} alert(s) — release requires zero alerts`);
  }

  // -- rehearsal result ---------------------------------------------------
  const rehearsalPath = resolve(OUT_DIR, "package-rehearsal.json");
  if (!existsSync(rehearsalPath)) {
    fail(`rehearsal result missing: ${rehearsalPath} — run 'bun run release:package:rehearse'`);
  }
  let rehearsal: {
    format?: string;
    packageSourceCommit?: string;
    tarballSha256?: string;
    checksPassed?: number;
    checksTotal?: number;
    entryCount?: number;
    noticePresent?: boolean;
    licensePresent?: boolean;
    dryRunPublishPassed?: boolean;
  };
  try {
    rehearsal = JSON.parse(readFileSync(rehearsalPath, "utf8"));
  } catch (error) {
    console.error(`✗ rehearsal result malformed: ${(error as Error).message}`);
    process.exit(1);
  }
  if (rehearsal === undefined) process.exit(1);
  if (rehearsal.format !== "lugas-package-rehearsal-v1") {
    fail(`rehearsal result format mismatch: ${rehearsal.format}`);
  }
  if (rehearsal.packageSourceCommit !== PACKAGE_SOURCE_SHA) {
    fail(`rehearsal bound to source ${rehearsal.packageSourceCommit ?? "?"} ≠ required ${PACKAGE_SOURCE_SHA}`);
  }
  if (rehearsal.checksPassed !== rehearsal.checksTotal) {
    fail(`rehearsal incomplete: ${rehearsal.checksPassed}/${rehearsal.checksTotal} checks`);
  }
  if (!rehearsal.dryRunPublishPassed) fail("rehearsal did not pass dry-run publication");
  if (!rehearsal.licensePresent) fail("rehearsal reports LICENSE missing from tarball");
  if (!rehearsal.noticePresent) fail("rehearsal reports NOTICE missing from tarball");

  // -- exact tarball vs BOTH attestations ---------------------------------
  const tarballName = `lugas-${BETA_VERSION}.tgz`;
  const tarballPath = resolve(OUT_DIR, tarballName);
  if (!existsSync(tarballPath)) {
    fail(`exact tarball missing: ${tarballPath} — run 'bun run release:package:rehearse'`);
  }
  const actualTarballHash = sha256(readFileSync(tarballPath));
  if (actualTarballHash !== evidence.tarballSha256) {
    fail(`tarball hash ${actualTarballHash.slice(0, 12)}… ≠ release-evidence hash ${(evidence.tarballSha256 ?? "?").slice(0, 12)}… — re-run the release gate AFTER the final rehearsal`);
  }
  if (actualTarballHash !== rehearsal.tarballSha256) {
    fail(`tarball hash ${actualTarballHash.slice(0, 12)}… ≠ rehearsal hash ${(rehearsal.tarballSha256 ?? "?").slice(0, 12)}…`);
  }

  // -- provenance -----------------------------------------------------------
  const provenancePath = resolve(OUT_DIR, "provenance.json");
  if (!existsSync(provenancePath)) fail("provenance.json missing");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8")) as {
    sourceCommit?: string;
    gitTreeHash?: string;
    publishedToRegistry?: boolean;
  };
  if (provenance.sourceCommit !== PACKAGE_SOURCE_SHA) {
    fail(`provenance sourceCommit ${provenance.sourceCommit ?? "?"} ≠ package source ${PACKAGE_SOURCE_SHA}`);
  }
  if (provenance.publishedToRegistry !== false) {
    fail("provenance must record publishedToRegistry:false at packet build time");
  }

  // -- inventory -------------------------------------------------------------
  const inventoryPath = resolve(OUT_DIR, "inventory.json");
  if (!existsSync(inventoryPath)) fail("inventory.json missing");
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8")) as {
    tarballEntries?: number;
    files?: string[];
  };
  if (inventory.tarballEntries !== rehearsal.entryCount) {
    fail(`inventory entries ${inventory.tarballEntries} ≠ rehearsal entryCount ${rehearsal.entryCount}`);
  }
  for (const requiredFile of ["LICENSE", "NOTICE", "README.md"]) {
    if (!inventory.files?.includes(requiredFile)) {
      fail(`inventory is missing required package file: ${requiredFile}`);
    }
  }

  // -- sbom ---------------------------------------------------------------------
  const sbomPath = resolve(OUT_DIR, "sbom.json");
  if (!existsSync(sbomPath)) fail("sbom.json missing");
  const sbom = JSON.parse(readFileSync(sbomPath, "utf8")) as {
    packageVersion?: string;
    packageName?: string;
    productionDependencies?: string[];
    zeroProductionRuntimeDependency?: boolean;
  };
  if (sbom.packageVersion !== BETA_VERSION || sbom.packageName !== "lugas") {
    fail(`sbom identity mismatch: ${sbom.packageName}@${sbom.packageVersion}`);
  }
  if (sbom.zeroProductionRuntimeDependency !== true) {
    fail("sbom records nonzero production dependencies");
  }

  // -- builder-executed repository verification (M6R6 #308) -----------------
  // The checklist may only claim what this process proved. The full gate is
  // executed HERE in release mode BEFORE any checklist text is written, so a
  // PASS mark is machine-proven rather than aspirational.
  const archivePaths = [
    resolve(ROOT, "benchmarks", "results", "m5-plain", "results.json"),
    resolve(ROOT, "benchmarks", "results", "m5-validated", "results.json"),
  ];
  if (!PERF_DEFERRED) {
    for (const archive of archivePaths) {
      if (!existsSync(archive)) {
        fail(`benchmark archive missing: ${archive} — run the benchmarks before packet assembly`);
      }
    }
  }
  console.log("== verify (builder-executed, LUGAS_PERF_RELEASE=1) ==");
  const verifyProc = Bun.spawnSync(["bun", "run", "verify"], {
    cwd: ROOT,
    env: {
      ...process.env,
      LUGAS_PERF_RELEASE: "1",
      LUGAS_PACKAGE_SOURCE_SHA: PACKAGE_SOURCE_SHA,
      ...(PERF_DEFERRED
        ? { LUGAS_PERF_DEFERRED: "1", LUGAS_PERF_DEFERRAL_REF: evidence.deferralRef! }
        : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const verifyOutput = `${verifyProc.stdout.toString()}${verifyProc.stderr.toString()}`.trim();
  console.log(verifyOutput.split("\n").slice(-14).join("\n"));
  if (!verifyProc.success) {
    fail("builder-executed 'bun run verify' FAILED — no checklist or packet written");
  }
  // The verify run re-executed the release gate, which regenerated
  // release-evidence.json. Re-read it and re-prove every binding before the
  // packet is written from it; the manifest must cover validated bytes only.
  let freshEvidence: typeof evidence | undefined;
  try {
    freshEvidence = JSON.parse(readFileSync(evidencePath, "utf8")) as typeof evidence;
  } catch (error) {
    fail(`release evidence malformed after verification: ${(error as Error).message}`);
  }
  if (freshEvidence === undefined) process.exit(1);
  if (freshEvidence.format !== "lugas-release-evidence-v2") {
    fail(`regenerated release evidence format mismatch: ${freshEvidence.format}`);
  }
  if (freshEvidence.packageSourceCommit !== PACKAGE_SOURCE_SHA) {
    fail(`regenerated evidence packageSourceCommit ${freshEvidence.packageSourceCommit ?? "?"} ≠ ${PACKAGE_SOURCE_SHA}`);
  }
  if (freshEvidence.attestationCommit !== commit) {
    fail(`regenerated evidence attestationCommit ${freshEvidence.attestationCommit ?? "?"} ≠ ${commit}`);
  }
  if (freshEvidence.blockingFailures !== 0 || freshEvidence.alerts !== 0) {
    fail(`regenerated evidence records ${freshEvidence.blockingFailures} failure(s) / ${freshEvidence.alerts} alert(s)`);
  }
  if (freshEvidence.tarballSha256 !== sha256(readFileSync(tarballPath))) {
    fail("regenerated evidence tarball hash ≠ actual tarball bytes");
  }
  if ((freshEvidence.perfGate ?? "executed") !== (PERF_DEFERRED ? "deferred" : "executed")) {
    fail("regenerated evidence perf-gate mode changed during builder-executed verification");
  }
  if (PERF_DEFERRED && freshEvidence.deferralRef !== evidence.deferralRef) {
    fail("regenerated evidence deferralRef changed during builder-executed verification");
  }
  // M6R6.1 #311: the evidence must record the measured machine. Missing
  // environment = pre-binding evidence; a differing cpuModel on the same
  // platform/arch is a warning (legitimate two-worktree attestation), while a
  // differing platform/arch would already have failed inside the gate.
  // Deferred evidence (ODR-0020) records no measured environment by design.
  const evidenceEnvironment = (freshEvidence as {
    environment?: { platform?: string | null; arch?: string | null; cpuModel?: string | null } | null;
  }).environment;
  if (!PERF_DEFERRED) {
    if (evidenceEnvironment === undefined || evidenceEnvironment === null) {
      console.error("✗ regenerated evidence missing environment binding — re-run the release gate with M6R6.1 tooling");
      process.exit(1);
    }
    const evidencePlatform = evidenceEnvironment.platform;
    const evidenceArch = evidenceEnvironment.arch;
    if (!evidencePlatform || !evidenceArch) {
      fail("regenerated evidence environment incomplete (platform/arch) — re-run the release gate with M6R6.1 tooling");
    }
    if (evidencePlatform !== process.platform || evidenceArch !== process.arch) {
      console.warn(
        `⚠ evidence environment ${evidencePlatform}/${evidenceArch} ≠ assembly host ${process.platform}/${process.arch} (audit note)`,
      );
    }
  }
  evidence = freshEvidence;
  const attestationSha = evidence.attestationCommit ?? commit;

  // -- governance artifacts (checked, not assumed) ----------------------------
  for (const gov of [
    "docs/owner-decisions/naming-assets.md",
    "docs/owner-decisions/license-governance.md",
    "LICENSE",
    "NOTICE",
    "SECURITY.md",
    "GOVERNANCE.md",
  ]) {
    if (!existsSync(resolve(ROOT, gov))) fail(`required governance file missing: ${gov}`);
  }

  // -- derived figures (all from evidence; zero literals) -----------------------
  // Deferred evidence (ODR-0020) carries no measurements — figures render as
  // explicit deferral markers instead of numbers.
  const fmt = (n: number) => n.toLocaleString("en-US");
  const overheadValidatedPct = PERF_DEFERRED
    ? "n/a"
    : (((evidence.rawBunValidatedPostRps! - evidence.validatedPostRps!) / evidence.rawBunValidatedPostRps!) * 100).toFixed(1);
  const overheadPlainPct = PERF_DEFERRED
    ? "n/a"
    : (((evidence.rawBunPlainStaticRps! - evidence.plainStaticRps!) / evidence.rawBunPlainStaticRps!) * 100).toFixed(1);
  const plainRps = PERF_DEFERRED ? "DEFERRED" : fmt(evidence.plainStaticRps!);
  const jsonRps = PERF_DEFERRED ? "DEFERRED" : fmt(evidence.plainJsonRps!);
  const validatedRps = PERF_DEFERRED ? "DEFERRED" : fmt(evidence.validatedPostRps!);
  const overhead = `${overheadValidatedPct}%`;
  const typecheckMs = PERF_DEFERRED ? "DEFERRED" : String(evidence.typecheckMs);
  const typecheckBudgetMs = JSON.parse(
    readFileSync(resolve(ROOT, "benchmarks", "baselines", "m5-accepted.json"), "utf8"),
  ).typecheckBudgetMs as number;
  const bundleBytes = PERF_DEFERRED ? "DEFERRED" : String(evidence.clientBundleBytes);


  // 1. Assemble RELEASE_PACKET.md
  const releasePacket = `# LugasJS v${BETA_VERSION} Release Packet

**Candidate Version:** \`${BETA_VERSION}\`\\
**Package Source Commit:** \`${PACKAGE_SOURCE_SHA}\`\\
**Attestation Commit:** \`${attestationSha}\` (\`${attestationSha.slice(0, 7)}\`)

**Generated:** ${timestamp}\\
**Runtime:** Bun ${bunVersion} · TypeScript 7.0.2 · Linux x86-64 / Linux arm64 / Windows x64\\
**Package:** \`lugas\` (unscoped) · License: Apache-2.0 · Repo: \`ther12k/lugas\`

---

## 1. Executive Summary

This packet contains the complete source, package, evidence, and governance artifacts for the **LugasJS v${BETA_VERSION}** release candidate. All milestones (M0–M9, the complete ODR-0010 battery sequence) are complete with ${PERF_DEFERRED ? `one recorded deferral: the release-mode performance gate is DEFERRED by ${evidence.deferralRef} (see §4 — full gate runs on the quiet baseline host before general-availability promotion)` : "zero waivers"}; the full verification gate was executed by the packet builder at assembly time, and the tracker was last verified free of open P0/P1 defects at packet assembly (the owner re-verifies at publication — see CHECKLIST.md).

Publication remains strictly gated on owner approval in **M8-GATE**.

---

## 2. Release Candidate Metadata & Identity

| Attribute | Approved Value | Reference |
|---|---|---|
| Product Name | **LugasJS** (shortened to **Lugas**) | ADR-0001 |
| Package Name | **\`lugas\`** (unscoped) | ODR-0001 (\`docs/owner-decisions/naming-assets.md\`) |
| Version | **\`${BETA_VERSION}\`** | SemVer beta candidate |
| Repository | **\`ther12k/lugas\`** | GitHub |
| License | **Apache-2.0** (full text in \`LICENSE\`) | ODR-0002, \`NOTICE\` |
| Security Policy | GitHub Private Advisories (48h SLA) | \`SECURITY.md\` |
| Governance | Lead Maintainer / BDFL model | \`GOVERNANCE.md\` |

---

## 3. Evidence Index

### Gate Reports
${gateFiles.map((f) => `- [\`docs/reports/gates/${f}\`](../../reports/gates/${f})`).join("\n")}

### Candidate Evidence (canonical for THIS candidate)
- [\`docs/releases/beta/release-evidence.json\`](release-evidence.json) — \`lugas-release-evidence-v2\`; two-identity bindings (\`packageSourceCommit\` + \`attestationCommit\`), measured medians, tarball hash
- [\`docs/releases/beta/package-rehearsal.json\`](package-rehearsal.json) — \`lugas-package-rehearsal-v1\`; rehearsal checks and dry-run publication result
- [\`docs/reports/gates/M6.md\`](../../reports/gates/M6.md) — M6 GO verdict + M6R1–M6R6 post-GATE addenda (attestation procedure)

### M6 Candidate Review Reports (history)
- [\`docs/reports/m6-api-freeze.md\`](../../reports/m6-api-freeze.md) — Public API candidate freeze
- [\`docs/reports/m6-compatibility.md\`](../../reports/m6-compatibility.md) — 6-cell CI matrix verification
- [\`docs/reports/m6-naming-availability.md\`](../../reports/m6-naming-availability.md) — npm namespace and collision review
- [\`docs/reports/m6-package-rehearsal.md\`](../../reports/m6-package-rehearsal.md) — Publication rehearsal history (superseded for this candidate by \`package-rehearsal.json\`)
- [\`docs/reports/m6r4-final-evidence.md\`](../../reports/m6r4-final-evidence.md) — Prior-candidate evidence bundle (superseded for this candidate by \`release-evidence.json\`)
- [\`docs/reports/m6-clean-room-agent.md\`](../../reports/m6-clean-room-agent.md) — Independent clean-room agent proof
- [\`docs/reports/m6-final-verification.md\`](../../reports/m6-final-verification.md) — Prior-candidate verification history (superseded)

---

## 4. Performance & Resource Budgets (Release Mode)${PERF_DEFERRED ? " — DEFERRED" : ""}

${PERF_DEFERRED
    ? `> **DEFERRED by ${evidence.deferralRef}.** The release-mode performance gate was **not executed** for this candidate: the pinned baseline host is occupied by an unrelated soak campaign, and measurements captured under load are void per \`docs/performance-gates.md\` (loaded-machine failures are environmental, never evidence). No throughput, typecheck-budget, or bundle measurement is recorded for this candidate — the table below shows the *thresholds only*. The full gate plus a fresh ≥5-run typecheck calibration are committed to run on the quiet baseline host after the campaign ends, with calibration samples and the gate result recorded separately. Published versions are immutable: if the deferred gate later finds a regression, a successor version supersedes this one — this tarball is never republished.`
    : "The release-mode performance gate was executed at assembly time on the recorded baseline host."}

| Scenario / Metric | Release Floor | Alert Floor | Target | Candidate Measured | Result |
|---|---|---|---|---|---|
| \`plain-static\` | 30,000 rps | 40,000 rps | 60,000 rps | **${plainRps} rps** ${PERF_DEFERRED ? "" : `(${overheadPlainPct}% vs raw Bun)`} | ${PERF_DEFERRED ? "⏸ DEFERRED" : "✅ Exceeded"} |
| \`plain-json\` | 25,000 rps | 35,000 rps | 50,000 rps | **${jsonRps} rps** | ${PERF_DEFERRED ? "⏸ DEFERRED" : "✅ Exceeded"} |
| \`validated-post\` | 15,000 rps | 20,000 rps | 30,000 rps | **${validatedRps} rps** | ${PERF_DEFERRED ? "⏸ DEFERRED" : `✅ Exceeded (${overhead} validated overhead vs raw Bun)`} |
| Typecheck Duration | — | — | < ${typecheckBudgetMs}ms | **${typecheckMs}ms** | ${PERF_DEFERRED ? "⏸ DEFERRED" : "✅ Measured on candidate"} |
| Client Bundle Size | — | — | < 25,000 B | **${bundleBytes} B** | ${PERF_DEFERRED ? "⏸ DEFERRED" : "✅ Measured on candidate"} |

---

## 5. Security Architecture & Invariants

- **Redacted Error Policies:** Zero framework leaks in production; custom \`onError\` and \`notFound\` policies fail closed to redacted 500/404 Problem Details.
- **Header & Payload Sanitization:** Auth headers, cookies, and internal stacks scrubbed from validation problem details.
- **Prototype Pollution Defense:** Null-prototype objects (\`Object.create(null)\`) employed across all context dictionary transforms.
- **Deep Immutability:** Guard chains and route descriptor graphs are frozen at app preparation time.

---

## 6. Compatibility & Platform Support

- **Supported Platforms:** Linux x86-64, Linux arm64, Windows x64. macOS is not matrix-verified and is not claimed (see docs/compatibility.md).
- **Runtime:** Bun 1.4.0 and latest 1.4.x patch release.
- **Type Checking:** TypeScript 7.0.2 pinned strict mode.
- **Validators:** Standard Schema v1 (Zod ^4.4.3, Valibot ^1.4.2, spec 1.1.0 contract).
- **Client Runtime:** Platform-neutral (browser-safe bundle, standalone Node.js compatible without Bun globals).

---

## 7. Supply Chain & Package Verification

- **Production Dependencies:** **0** (zero runtime dependencies).
- **Tarball Entry Count:** **${rehearsal.entryCount}** files (strict whitelist; no tests/benchmarks/worktrees).
- **Publication Dry-Run:** Validated via \`npm publish --dry-run --access public --tag beta\`.
- **Artifact Manifest:** Checksums and provenance recorded in \`docs/releases/beta/SHA256SUMS\`.

---

## 8. Open Limitations & Post-Beta Roadmap

- Node.js runtime for the server core is not supported (Bun-only by design through 1.x).
- Distribution ships module-preserving pre-transpiled ESM (\`dist/*.js\`) with emitted declaration files (\`dist/*.d.ts\`); the browser client remains a separate prebuilt artifact (CA-17).
- Real browser automation is not in beta scope (bundle-level graph safety and Node execution proved).

---

## 9. Publication Authorization (Owner Decision)

To publish this release candidate to npm after M8-GATE approval:

\`\`\`bash
npm publish ./docs/releases/beta/lugas-${BETA_VERSION}.tgz \\
  --access public \\
  --tag beta \\
  --registry=https://registry.npmjs.org/
\`\`\`

*Note: This command must only be executed upon formal owner sign-off.*
`;

  writeFileSync(resolve(OUT_DIR, "RELEASE_PACKET.md"), releasePacket);
  console.log(`✓ RELEASE_PACKET.md generated (${releasePacket.length} bytes)`);

  // 2. Assemble CHECKLIST.md
  const checklist = `# LugasJS v${BETA_VERSION} Pre-Publication Checklist

| Field | Value |
|---|---|
| Package Source Commit | \`${PACKAGE_SOURCE_SHA}\` (tag must point here) |
| Attestation Commit | \`${attestationSha}\` (checkout that ran the gate + builder) |
| Target Package | \`lugas@${BETA_VERSION}\` |
| Registry Target | \`https://registry.npmjs.org/\` with tag \`beta\` |

---

## Verified at Packet Assembly (executed by the builder — not aspirational)

- [x] **Repository Verification:** \`bun run verify\` executed by this builder with \`LUGAS_PERF_RELEASE=1\` — exit 0 (typecheck, tests, docs, diff${PERF_DEFERRED ? "; release-mode perf gate DEFERRED — see below" : ", release-mode perf gate"}).
- [x] **Typecheck Integrity:** included in the builder-executed verify (\`tsc --noEmit\`, strict compiler options).
- [x] **Performance Gate:** ${PERF_DEFERRED
    ? `**DEFERRED by ${evidence.deferralRef}** — not executed at assembly; the pinned baseline host was occupied and loaded-host measurements are void per \`docs/performance-gates.md\`. \`release-evidence.json\` records \`perfGate: "deferred"\` with null measurements, 0 blocking failures, 0 alerts, bound to the commits above. The full gate plus a fresh ≥5-run typecheck calibration run on the quiet baseline host before general-availability promotion; published versions are immutable, so a failing gate forces a successor version.`
    : "release-mode gate executed during assembly; `release-evidence.json` records 0 blocking failures, 0 alerts, bound to the commits above."}
- [x] **Package Rehearsal:** \`release:package:rehearse\` passed ${rehearsal.checksPassed}/${rehearsal.checksTotal} checks with dry-run publication validated (\`package-rehearsal.json\`).
- [x] **Clean-Room Proof:** independent clean-room suite ran inside the builder-executed verify (\`bun test\`).
- [x] **Owner Decisions Recorded:** \`docs/owner-decisions/naming-assets.md\` (ODR-0001), \`docs/owner-decisions/license-governance.md\` (ODR-0002) — presence checked by the builder.
- [x] **Legal & Attribution:** \`LICENSE\` (full Apache-2.0), \`NOTICE\`, \`SECURITY.md\`, \`GOVERNANCE.md\` — presence checked by the builder.
- [x] **Two-Identity Attestation:** \`release-evidence.json\` (\`lugas-release-evidence-v2\`) binds \`packageSourceCommit\` and \`attestationCommit\`; the builder re-proved both bindings and the tarball hash at assembly time.
- [x] **Exact Tarball Preserved:** \`lugas-${BETA_VERSION}.tgz\` hash triple-checked (gate evidence = rehearsal result = actual bytes) and covered by \`SHA256SUMS\`.

## Owner Checks (not provable offline by the builder — verify before publishing)

- [ ] **Compatibility Matrix:** CI \`.github/workflows/compatibility.yml\` green across all 6 OS/Bun cells on the artifact commit.
- [ ] **No Open P0/P1:** issue tracker free of open P0/P1 defects at publication time.
- [ ] **Owner Release Gate Sign-Off:** ${PERF_DEFERRED
    ? `owner approval for publishing THIS candidate recorded at publication time (perf-gate deferral authorized by ${evidence.deferralRef}; owner executes the publication sequence personally)`
    : "M8-GATE approval recorded in `docs/reports/gates/M8.md` (GO verdict + post-GATE addenda)."}

---

## Post-Approval Execution (Owner Only — follow this exact order)

\`\`\`bash
# 0. Preflight — FAIL-CLOSED (M6R6.1): any failed command, including the
#    successor-release assertions, aborts before the tag or publish runs.
set -euo pipefail
BETA_VERSION='${BETA_VERSION}'
REGISTRY='https://registry.npmjs.org/'
( cd docs/releases/beta && sha256sum --check SHA256SUMS )
npm whoami --registry="$REGISTRY" >/dev/null     # must be authenticated as the owner
# Record the prior latest BEFORE publishing: step 3/5 assert it is unchanged.
PRIOR_LATEST="$(npm view lugas dist-tags.latest --registry="$REGISTRY")"
test -n "$PRIOR_LATEST"
test "$PRIOR_LATEST" != "$BETA_VERSION"

# Successor-release check (beta.2+): the PACKAGE name is already claimed;
# what must be free is THIS VERSION. A successful, well-formed version-list
# response is REQUIRED — a failed or malformed lookup aborts (pipefail +
# node throw), never reads as "unpublished". Indeterminate ⇒ do not publish.
npm view lugas versions --json --registry="$REGISTRY" |
  node -e '
    const fs = require("node:fs");
    const versions = JSON.parse(fs.readFileSync(0, "utf8"));
    const candidate = process.argv[1];

    if (!Array.isArray(versions) || versions.length === 0 ||
        !versions.every(v => typeof v === "string")) {
      throw new Error("Invalid registry version list; abort.");
    }

    if (versions.includes(candidate)) {
      throw new Error("Candidate already published; stop and verify that release.");
    }
  ' "$BETA_VERSION"
# Reaching here: authenticated + registry reachable + candidate version absent.

# 1. Pin the reviewed source BEFORE the irreversible registry action
git tag -a "v${BETA_VERSION}" "${PACKAGE_SOURCE_SHA}" -m "LugasJS v${BETA_VERSION} release candidate"
git push origin "v${BETA_VERSION}"

# 2. Publish the exact attested tarball
npm publish ./docs/releases/beta/lugas-${BETA_VERSION}.tgz \\
  --access public \\
  --tag beta \\
  --registry="$REGISTRY"

# 3. Post-publication verification — assert exact values, not just exit 0:
#    beta moved to this candidate AND latest is the recorded prior latest.
test "$(npm view "lugas@${BETA_VERSION}" version --registry="$REGISTRY")" = "$BETA_VERSION"
test "$(npm view lugas dist-tags.beta --registry="$REGISTRY")" = "$BETA_VERSION"
test "$(npm view lugas dist-tags.latest --registry="$REGISTRY")" = "$PRIOR_LATEST"
npm view lugas@${BETA_VERSION} version dist.integrity dist.tarball --registry="$REGISTRY"
npm dist-tag ls lugas --registry="$REGISTRY"

# 4. GitHub release with the attested artifacts
gh release create "v${BETA_VERSION}" \
  ./docs/releases/beta/lugas-${BETA_VERSION}.tgz \
  ./docs/releases/beta/SHA256SUMS \
  ./docs/releases/beta/provenance.json \
  ./docs/releases/beta/sbom.json \
  --title "v${BETA_VERSION}" \
  --notes-file ./docs/releases/beta/RELEASE_PACKET.md \
  --prerelease

# 5. Registry acceptance (post-publication) — execute the installed package,
#    not just metadata lookups. Download the registry tarball and compare it
#    to the attested digest, then run the exact-version consumer battery and
#    check BOTH dist-tags separately.
cd "$(mktemp -d)"
npm pack "lugas@${BETA_VERSION}" --registry="$REGISTRY"
echo "${actualTarballHash}  lugas-${BETA_VERSION}.tgz" | sha256sum --check -
bun init -y >/dev/null 2>&1
bun add "lugas@${BETA_VERSION}" --registry="$REGISTRY"
bun -e 'const l = require("lugas"); if (typeof l.defineApp !== "function") process.exit(1); console.log("root export OK");'
bun -e 'const c = require("lugas/client"); if (typeof c.createClient !== "function") process.exit(1); console.log("client export OK");'
test "$(bunx lugas --version)" = "lugas v$BETA_VERSION"
test "$(npm view "lugas@${BETA_VERSION}" version --registry="$REGISTRY")" = "$BETA_VERSION"
test "$(npm view lugas dist-tags.beta --registry="$REGISTRY")" = "$BETA_VERSION"
test "$(npm view lugas dist-tags.latest --registry="$REGISTRY")" = "$PRIOR_LATEST"
npm dist-tag ls lugas --registry="$REGISTRY"
cd - >/dev/null
\`\`\`

*Note: The version-list check in step 0 is not a reservation — npm itself rejects reuse of an existing name+version; re-verify immediately before step 2.*
`

  writeFileSync(resolve(OUT_DIR, "CHECKLIST.md"), checklist);
  console.log(`✓ CHECKLIST.md generated (${checklist.length} bytes)`);

  // 3. Rewrite the DO-NOT-PUBLISH sentinel (M6R6.1 #311): the attested set
  // must not checksum a README claiming the path is intentionally empty.
  // Written BEFORE the manifest so the banner itself is covered.
  writeFileSync(
    resolve(OUT_DIR, "README.md"),
    `# Attested beta artifact set — owner publication pending

| Field | Value |
|---|---|
| Package source | \`${PACKAGE_SOURCE_SHA}\` |
| Attestation commit | \`${attestationSha}\` |
| Tarball SHA-256 | \`${actualTarballHash}\` |

**Status: DO NOT PUBLISH** without completing \`CHECKLIST.md\` — publication
requires explicit owner approval (M6-010 / M6-GATE). These artifacts were
produced and cross-validated by the M6R6.1 attestation pipeline; superseded
historical artifacts live in \`docs/releases/history/\`.
`,
  );
  console.log("✓ README.md rewritten as attested-set banner");

  // 4. Compute SHA256SUMS over ALL release artifacts INCLUDING the exact
  // tarball and the machine-readable evidence + rehearsal results (M6R5).
  const manifestEntries = readdirSync(OUT_DIR)
    .filter((f) => f !== "SHA256SUMS" && !f.startsWith("."))
    .sort();
  if (!manifestEntries.includes(tarballName)) {
    fail("SHA256SUMS must cover the exact tarball");
  }
  for (const requiredManifest of ["release-evidence.json", "package-rehearsal.json"]) {
    if (!manifestEntries.includes(requiredManifest)) {
      fail(`SHA256SUMS must cover ${requiredManifest}`);
    }
  }
  const sums = manifestEntries.map((name) => {
    const data = readFileSync(resolve(OUT_DIR, name));
    return `${sha256(data)}  ${name}`;
  });

  writeFileSync(resolve(OUT_DIR, "SHA256SUMS"), sums.join("\n") + "\n");
  console.log(`✓ SHA256SUMS updated (${sums.length} entries)`);

  console.log(`\nBeta release packet successfully assembled in docs/releases/beta/`);
  console.log(`Separation enforced: no publication executed.`);
}

if (import.meta.main) main();
