import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  checkEvidence,
  type TreeProbe,
} from "../../scripts/release/check-evidence-consistency";
import { validateCandidateChangelogStatus } from "../../scripts/release/build-beta-packet";

const DRAFT_DECLARATION =
  "**Candidate status declaration:** `draft; not qualified; not attested; not published; no dist-tag applied`";

const CANDIDATE = "0.1.0-beta.8";
const SOURCE = "1".repeat(40);
const ATTESTATION = "2".repeat(40); // differs from source on purpose
const TREE = "3".repeat(40);
const PACKET = "docs/releases/beta";
const enc = new TextEncoder();

/** Minimal ustar+gzip tarball with only package/package.json. */
function makeTarball(version: string): Uint8Array {
  const body = enc.encode(JSON.stringify({ name: "lugas", version }));
  const header = new Uint8Array(512);
  const write = (offset: number, value: string) => header.set(enc.encode(value), offset);
  write(0, "package/package.json");
  write(100, "0000644\0");
  write(124, `${body.length.toString(8).padStart(11, "0")}\0`);
  write(136, "00000000000\0");
  write(156, "0");
  write(257, "ustar\0");
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((a, b) => a + b, 0);
  write(148, `${checksum.toString(8).padStart(6, "0")}\0 `);
  const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
  padded.set(body);
  const tar = new Uint8Array(512 + padded.length + 1024);
  tar.set(header); tar.set(padded, 512);
  return Bun.gzipSync(tar);
}
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Synthetic recorded-evidence repo mirroring the real packet formats. */
function makeFiles(): Map<string, Uint8Array> {
  const tarball = makeTarball(CANDIDATE);
  const digest = sha256(tarball);
  const files = new Map<string, Uint8Array>();
  const put = (path: string, content: string | Uint8Array) =>
    files.set(path, typeof content === "string" ? enc.encode(content) : content);

  put("scripts/release/candidate-version.ts", `export const CANDIDATE_VERSION = "${CANDIDATE}";\n`);
  for (const name of ["package-beta", "build-beta-packet"]) {
    put(
      `scripts/release/${name}.ts`,
      `import { CANDIDATE_VERSION } from "./candidate-version";\nconst BETA_VERSION = CANDIDATE_VERSION;\n`,
    );
  }
  put("package.json", JSON.stringify({ name: "lugas", private: true, version: "0.0.0" }));
  put(
    "CHANGELOG.md",
    `# Changelog\n\n## [Unreleased]\n\n- CA-22 fix, not in any candidate yet.\n\n## [${CANDIDATE}] — published 2026-12-13\n\n- Documentation fix shipped in this candidate.\nTarball sha256 \`${digest}\`.\nPublished \`${CANDIDATE}\` to npm under the \`beta\` dist-tag. \`latest\` stays at \`0.1.0-beta.4\`.\n`,
  );
  put("README.md", "Verified matrix: Bun 1.4.x on Linux x86-64, Linux arm64, and Windows x64.\n");
  put(
    "docs/compatibility.md",
    "| Server core | Linux x86-64 | Linux arm64 | Windows x64 |\nmacOS is not part of the matrix.\n",
  );
  put(
    ".github/workflows/compatibility.yml",
    "jobs:\n  compat:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, ubuntu-24.04-arm, windows-latest]\n",
  );
  put(
    `${PACKET}/RELEASE_PACKET.md`,
    `**Package Source Commit:** \`${SOURCE}\`\\\n**Attestation Commit:** \`${ATTESTATION}\` (\`2222222\`)\nPublication remains strictly gated on owner approval.\n- **Supported Platforms:** Linux x86-64, Linux arm64, Windows x64. macOS is not matrix-verified and is not claimed.\n`,
  );
  put(
    `${PACKET}/CHECKLIST.md`,
    `# LugasJS v${CANDIDATE} Pre-Publication Checklist\n| Package Source Commit | \`${SOURCE}\` |\n| Attestation Commit | \`${ATTESTATION}\` |\n`,
  );
  put(
    `${PACKET}/README.md`,
    `# Attested beta artifact set — owner publication pending\n| Package source | \`${SOURCE}\` |\n| Attestation commit | \`${ATTESTATION}\` |\n| Tarball SHA-256 | \`${digest}\` |\n**Status: DO NOT PUBLISH** without owner approval.\n`,
  );
  put(`${PACKET}/provenance.json`, JSON.stringify({
    packageVersion: CANDIDATE, sourceCommit: SOURCE, gitTreeHash: TREE, publishedToRegistry: false,
  }));
  put(`${PACKET}/release-evidence.json`, JSON.stringify({
    format: "lugas-release-evidence-v2",
    packageSourceCommit: SOURCE, attestationCommit: ATTESTATION, tarballSha256: digest,
    blockingFailures: 0, alerts: 0,
  }));
  put(`${PACKET}/package-rehearsal.json`, JSON.stringify({
    packageSourceCommit: SOURCE, tarballSha256: digest,
  }));
  put(`${PACKET}/inventory.json`, JSON.stringify({ version: CANDIDATE }));
  put(`${PACKET}/sbom.json`, JSON.stringify({ packageVersion: CANDIDATE }));
  put(`${PACKET}/lugas-${CANDIDATE}.tgz`, tarball);
  put("docs/reports/issues/CA-22.md", "# CA-22\n");
  put("docs/reports/issues/CA-26-verify-gate.md", "# CA-26\n");
  put("docs/reports/issues/451-release-branch-audit.md", "# S1\n");
  put(
    "docs/reports/issues/451-ca22-installed-artifact.md",
    "# S2\nRegistry beta.9 verification remains owner-gated.\n",
  );
  refreshSums(files);
  return files;
}

function refreshSums(files: Map<string, Uint8Array>): void {
  const names = [...files.keys()]
    .filter((p) => p.startsWith(`${PACKET}/`) && p !== `${PACKET}/SHA256SUMS`)
    .map((p) => p.slice(PACKET.length + 1))
    .sort();
  files.set(
    `${PACKET}/SHA256SUMS`,
    enc.encode(names.map((n) => `${sha256(files.get(`${PACKET}/${n}`)!)}  ${n}`).join("\n") + "\n"),
  );
}


/** Consistent draft candidate: beta.9-style draft status, executed evidence
 * with alerts (qualification inconclusive), draft wording everywhere. */
function makeDraftFiles(): Map<string, Uint8Array> {
  const files = makeFiles();
  const digest = sha256(makeTarball(CANDIDATE));
  const set = (path: string, content: string) => files.set(path, enc.encode(content));
  set(
    "CHANGELOG.md",
    `# Changelog\n\n## [Unreleased]\n\n## [${CANDIDATE}] — draft, candidate preparation only\n\n${DRAFT_DECLARATION}\n\nBenchmark inconclusive due to drift; no performance claim.\n\n- Documentation fix in this candidate.\n`,
  );
  set(
    `${PACKET}/RELEASE_PACKET.md`,
    `**Package Source Commit:** \`${SOURCE}\`\\\n**Attestation Commit:** \`${ATTESTATION}\` (\`2222222\`)\n${DRAFT_DECLARATION}\nPerformance qualification inconclusive on this host.\nPublication remains strictly gated on owner approval.\n- **Supported Platforms:** Linux x86-64, Linux arm64, Windows x64. macOS is not matrix-verified and is not claimed.\n`,
  );
  set(
    `${PACKET}/CHECKLIST.md`,
    `# LugasJS v${CANDIDATE} Pre-Publication Checklist\n${DRAFT_DECLARATION}\n| Package Source Commit | \`${SOURCE}\` |\n| Attestation Commit | \`${ATTESTATION}\` |\n`,
  );
  set(
    `${PACKET}/README.md`,
    `# Draft beta artifact set — owner publication pending\n${DRAFT_DECLARATION}\n| Package source | \`${SOURCE}\` |\n| Attestation commit | \`${ATTESTATION}\` |\n| Tarball SHA-256 | \`${digest}\` |\n**Status: DO NOT PUBLISH** without owner approval.\n`,
  );
  set(
    `${PACKET}/release-evidence.json`,
    JSON.stringify({
      format: "lugas-release-evidence-v2",
      packageSourceCommit: SOURCE, attestationCommit: ATTESTATION, tarballSha256: digest,
      blockingFailures: 0, alerts: 3,
    }),
  );
  refreshSums(files);
  return files;
}

/** Valid draft-v1 fixture (F6): verification identity labels everywhere
 * and a complete inconclusive attempt. Negative tests start here and
 * mutate exactly one field, so a failure names that field's diagnostic
 * and cannot be an identity-mismatch false positive. */
function makeDraftEvidenceFiles(): Map<string, Uint8Array> {
  const files = makeDraftFiles();
  const digest = sha256(makeTarball(CANDIDATE));
  for (const path of [`${PACKET}/RELEASE_PACKET.md`, `${PACKET}/CHECKLIST.md`, `${PACKET}/README.md`]) {
    const raw = new TextDecoder().decode(files.get(path)!);
    files.set(
      path,
      enc.encode(
        raw
          .replaceAll("Attestation Commit", "Verification Commit")
          .replaceAll("Attestation commit", "Verification commit"),
      ),
    );
  }
  files.set(
    `${PACKET}/release-evidence.json`,
    enc.encode(JSON.stringify({
      format: "lugas-release-evidence-draft-v1", status: "draft",
      packageName: "lugas", packageVersion: CANDIDATE,
      packageSourceCommit: SOURCE, verificationCommit: ATTESTATION, tarballSha256: digest,
      perfGate: {
        status: "inconclusive",
        reason: "host drift",
        attemptRecord: "docs/reports/issues/451-S6-beta9-qualification.md",
        attempt: { gateExitCode: 1, blockingFailures: 4, alerts: 3 },
      },
    })),
  );
  refreshSums(files);
  return files;
}

/** Mutate exactly one JSON field of the draft evidence fixture. */
function mutateEvidence(
  mutateFn: (evidence: Record<string, any>) => void,
): Map<string, Uint8Array> {
  const files = makeDraftEvidenceFiles();
  const evidence = JSON.parse(
    new TextDecoder().decode(files.get(`${PACKET}/release-evidence.json`)!),
  ) as Record<string, any>;
  mutateFn(evidence);
  files.set(`${PACKET}/release-evidence.json`, enc.encode(JSON.stringify(evidence)));
  refreshSums(files);
  return files;
}

function mutateFiles(files: Map<string, Uint8Array>, path: string, from: string, to: string) {
  const raw = new TextDecoder().decode(files.get(path)!);
  if (!raw.includes(from)) throw new Error(`fixture drift: ${from} not in ${path}`);
  files.set(path, enc.encode(raw.replace(from, to)));
  if (path.startsWith(`${PACKET}/`) && path !== `${PACKET}/SHA256SUMS`) refreshSums(files);
  return files;
}

const match: TreeProbe = { status: "match" };
const run = (files: Map<string, Uint8Array>, probe: TreeProbe = match) =>
  checkEvidence(files, () => probe);
const mutate = (path: string, from: string, to: string) => {
  const files = makeFiles();
  const raw = new TextDecoder().decode(files.get(path)!);
  if (!raw.includes(from)) throw new Error(`fixture drift: ${from} not in ${path}`);
  files.set(path, enc.encode(raw.replace(from, to)));
  if (path.startsWith(`${PACKET}/`) && path !== `${PACKET}/SHA256SUMS`) refreshSums(files);
  return files;
};

describe("check-evidence-consistency", () => {
  test("baseline recorded evidence passes; attestation may differ from source", () => {
    const r = run(makeFiles());
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("SUMMARY PASS");
    expect(r.output).toContain("packet snapshot PRE coexists with CHANGELOG POST");
  });

  test("absent source object is INCONCLUSIVE, never PASS, and non-blocking", () => {
    const r = run(makeFiles(), { status: "absent" });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("INCONCLUSIVE tree");
    expect(r.output).toContain("inconclusive=1");
    expect(r.output).not.toContain("PASS tree");
  });

  test("tree mismatch is a finding; probe error wins with exit 2", () => {
    expect(run(makeFiles(), { status: "mismatch", actualTree: "4".repeat(40) }).exitCode).toBe(1);
    expect(run(makeFiles(), { status: "error", reason: "boom" }).exitCode).toBe(2);
  });

  test("duplicate candidate declaration and hardcoded version literal fail", () => {
    const dup = mutate(
      "scripts/release/candidate-version.ts",
      `export const CANDIDATE_VERSION = "${CANDIDATE}";`,
      `export const CANDIDATE_VERSION = "${CANDIDATE}";\nexport const CANDIDATE_VERSION = "0.1.0-beta.9";`,
    );
    expect(run(dup).exitCode).toBe(1);
    const hardcoded = mutate(
      "scripts/release/package-beta.ts",
      "const BETA_VERSION = CANDIDATE_VERSION;",
      'const BETA_VERSION = "0.1.0-beta.9";',
    );
    const r = run(hardcoded);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("FINDING candidate-version");
  });

  test("manifest drift and non-workspace root version fail", () => {
    expect(run(mutate(`${PACKET}/sbom.json`, CANDIDATE, "0.1.0-beta.7")).exitCode).toBe(1);
    expect(run(mutate(`${PACKET}/inventory.json`, CANDIDATE, "0.1.0-beta.9")).exitCode).toBe(1);
    expect(run(mutate("package.json", '"0.0.0"', '"0.1.0-beta.7"')).exitCode).toBe(1);
  });

  test("support claim beyond matrix and unknown runner fail; macOS exclusion passes", () => {
    const claim = mutate("README.md", "Windows x64", "Windows x64, and macOS");
    const r = run(claim);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("FINDING support-claim");
    const dropped = mutate(`${PACKET}/RELEASE_PACKET.md`, "Linux arm64, ", "");
    expect(run(dropped).exitCode).toBe(1);
    const unknown = mutate(".github/workflows/compatibility.yml", "windows-latest", "freebsd-latest");
    expect(run(unknown).output).toContain("unknown runner");
  });

  test("source and attestation copy drift fail independently", () => {
    expect(run(mutate(`${PACKET}/package-rehearsal.json`, SOURCE, "9".repeat(40))).exitCode).toBe(1);
    expect(run(mutate(`${PACKET}/CHECKLIST.md`, ATTESTATION, "9".repeat(40))).exitCode).toBe(1);
    expect(run(mutate(`${PACKET}/provenance.json`, TREE, "xyz")).exitCode).toBe(1);
  });

  test("one flipped tarball byte and stale SHA256SUMS fail", () => {
    const files = makeFiles();
    const tarball = new Uint8Array(files.get(`${PACKET}/lugas-${CANDIDATE}.tgz`)!);
    tarball[0] = tarball[0]! ^ 1;
    files.set(`${PACKET}/lugas-${CANDIDATE}.tgz`, tarball);
    expect(run(files).exitCode).toBe(1);
    const uncovered = makeFiles();
    uncovered.set(`${PACKET}/extra.txt`, enc.encode("not covered"));
    expect(run(uncovered).output).toContain("SHA256SUMS coverage");
    const traversal = mutate(`${PACKET}/SHA256SUMS`, "inventory.json", "../inventory.json");
    expect(run(traversal).output).toContain("unsafe path");
  });

  test("published CHANGELOG without digest/dist-tag/latest record fails", () => {
    const digest = sha256(makeTarball(CANDIDATE));
    expect(run(mutate("CHANGELOG.md", digest, "0".repeat(64))).exitCode).toBe(1);
    expect(run(mutate("CHANGELOG.md", "`beta` dist-tag", "`next` dist-tag")).exitCode).toBe(1);
    expect(run(mutate("CHANGELOG.md", "`latest` stays at `0.1.0-beta.4`", "done")).exitCode).toBe(1);
    const promoted = mutate("CHANGELOG.md", "`0.1.0-beta.4`", `\`${CANDIDATE}\``);
    expect(run(promoted).output).toContain("without an explicit promotion");
  });

  test("missing phase labels and missing evidence doc fail", () => {
    expect(run(mutate(`${PACKET}/CHECKLIST.md`, "Pre-Publication", "Release")).exitCode).toBe(1);
    expect(run(mutate(`${PACKET}/README.md`, "DO NOT PUBLISH", "PUBLISHED")).exitCode).toBe(1);
    const files = makeFiles();
    files.delete("docs/reports/issues/CA-26-verify-gate.md");
    const r = run(files);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("missing-file");
  });

  test("S2 beta.9 claim without owner-gated boundary fails", () => {
    const files = mutate(
      "docs/reports/issues/451-ca22-installed-artifact.md",
      "remains owner-gated",
      "passed",
    );
    expect(run(files).exitCode).toBe(1);
  });

  test("empty Unreleased and unpublished candidate without CHANGELOG digest pass", () => {
    const files = makeFiles();
    const digest = sha256(makeTarball(CANDIDATE));
    files.set(
      "CHANGELOG.md",
      enc.encode(
        `# Changelog\n\n## [Unreleased]\n\n## [${CANDIDATE}] — attested 2026-12-02, superseded unpublished\n\n- Attested change.\nNo digest cited pre-publication.\n`,
      ),
    );
    expect(digest.length).toBe(64);
    expect(run(files).exitCode).toBe(0);
  });

  test("invalid UTF-8 evidence, unknown status, POST/PRE contradiction fail", () => {
    const bad = makeFiles();
    bad.set(`${PACKET}/SHA256SUMS`, new Uint8Array([0xff]));
    expect(run(bad).exitCode).toBe(1);
    expect(run(mutate("CHANGELOG.md", "published 2026-12-13", "publshed 2026-12-13")).exitCode).toBe(1);
    expect(run(mutate(`${PACKET}/provenance.json`, "false", "true")).exitCode).toBe(1);
  });

  test("renamed older tarball and empty candidate section fail", () => {
    const files = makeFiles();
    const old = makeTarball("0.1.0-beta.7");
    files.set(`${PACKET}/lugas-${CANDIDATE}.tgz`, old);
    refreshSums(files);
    // Digests now disagree too; internal identity must be named.
    expect(run(files).output).toContain("tarball internal identity");
    const empty = mutate("CHANGELOG.md", "- Documentation fix shipped in this candidate.\n", "");
    expect(run(empty).output).toContain("records no changes");
    const dup = mutate("CHANGELOG.md", "- Documentation fix", "- CA-22 fix");
    expect(run(dup).output).toContain("both [Unreleased]");
  });

  test("S2 registry claim with unrelated remains fails; missing boundary fails", () => {
    const claim = mutate(
      "docs/reports/issues/451-ca22-installed-artifact.md",
      "Registry beta.9 verification remains owner-gated.",
      "Registry beta.9 verification passed.\nStable remains on HOLD.",
    );
    expect(run(claim).exitCode).toBe(1);
    const gone = mutate(
      "docs/reports/issues/451-ca22-installed-artifact.md",
      "Registry beta.9 verification remains owner-gated.",
      "Local artifact only.",
    );
    expect(run(gone).exitCode).toBe(1);
  });

  test("unknown claimed platform fails", () => {
    expect(run(mutate("README.md", "Windows x64", "Windows x64, FreeBSD x64")).exitCode).toBe(1);
  });

  test("attested header with published record and S2 PASS claim fail", () => {
    expect(run(mutate("CHANGELOG.md", "published 2026-12-13", "attested 2026-12-13")).output)
      .toContain("contradicts a published record");
    const claim = mutate(
      "docs/reports/issues/451-ca22-installed-artifact.md",
      "Registry beta.9 verification remains owner-gated.",
      "Registry beta.9 verification: PASS. Publication remains owner-gated.",
    );
    expect(run(claim).exitCode).toBe(1);
    const cross = mutate(
      "docs/reports/issues/451-ca22-installed-artifact.md",
      "Registry beta.9 verification remains owner-gated.",
      "Registry beta.9 verification remains owner-gated.\n\nRegistry beta.9 verification completed successfully.",
    );
    expect(run(cross).exitCode).toBe(1);
  });

  test("duplicate internal manifest and beta.80 dist-tag record fail", () => {
    const files = makeFiles();
    const dup = Bun.gzipSync(
      Uint8Array.from([...Bun.gunzipSync(makeTarball(CANDIDATE) as Uint8Array<ArrayBuffer>), ...Bun.gunzipSync(makeTarball("0.1.0-beta.7") as Uint8Array<ArrayBuffer>)]),
    );
    files.set(`${PACKET}/lugas-${CANDIDATE}.tgz`, dup);
    refreshSums(files);
    expect(run(files).output).toContain("not a readable gzip tar");
    const beta80 = mutate("CHANGELOG.md", "Published `0.1.0-beta.8`", "Published `0.1.0-beta.80`");
    expect(run(beta80).output).toContain("does not record beta");
  });
  test("consistent draft candidate passes as PRE, explicitly not qualified", () => {
    const r = run(makeDraftFiles());
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("draft: executed evidence 3 alert(s), qualification inconclusive, not qualified");
    expect(r.output).toContain("packet snapshot PRE coexists with CHANGELOG PRE");
  });

  test("suffixed or reworded draft status is unrecognized, never a fallback", () => {
    const suffixed = mutateFiles(makeDraftFiles(), "CHANGELOG.md",
      "draft, candidate preparation only", "draft, candidate preparation only, qualified");
    expect(run(suffixed).output).toContain("header status is missing or unrecognized");
    const bare = mutateFiles(makeDraftFiles(), "CHANGELOG.md",
      "draft, candidate preparation only", "draft");
    expect(run(bare).exitCode).toBe(1);
  });

  test("draft claiming qualified, published, attested, or dist-tag fails (F1)", () => {
    // The Astra contradiction example, appended outside the declaration.
    const contradiction = mutateFiles(makeDraftFiles(), `${PACKET}/RELEASE_PACKET.md`,
      "Performance qualification inconclusive on this host.",
      "Draft candidate — not qualified, published, attested.");
    const contradictionResult = run(contradiction);
    expect(contradictionResult.exitCode).toBe(1);
    expect(contradictionResult.output).toContain("affirmative status claim");
    const qualified = mutateFiles(makeDraftFiles(), `${PACKET}/CHECKLIST.md`,
      DRAFT_DECLARATION, `${DRAFT_DECLARATION}\nThis candidate is qualified.`);
    expect(run(qualified).output).toContain('affirmative status claim "qualified"');
    const published = mutateFiles(makeDraftFiles(), "CHANGELOG.md",
      "no performance claim.", "no performance claim. Published 2026-12-14.");
    expect(run(published).output).toContain('affirmative status claim "Published"');
    const distTag = mutateFiles(makeDraftFiles(), `${PACKET}/README.md`,
      "**Status: DO NOT PUBLISH** without owner approval.",
      `**Status: DO NOT PUBLISH** without owner approval. beta -> ${CANDIDATE} applied.`);
    expect(run(distTag).output).toContain("affirmative status claim");
    const prov = mutateFiles(makeDraftFiles(), `${PACKET}/provenance.json`, "false", "true");
    expect(run(prov).exitCode).toBe(1);
  });

  test("draft without the structured declaration in any canonical doc fails (F1)", () => {
    for (const path of ["CHANGELOG.md", `${PACKET}/RELEASE_PACKET.md`, `${PACKET}/CHECKLIST.md`, `${PACKET}/README.md`]) {
      const missing = mutateFiles(makeDraftFiles(), path, DRAFT_DECLARATION, "Draft candidate.");
      const r = run(missing);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("structured status declaration(s), expected exactly 1");
    }
    const duplicated = mutateFiles(makeDraftFiles(), `${PACKET}/README.md`,
      DRAFT_DECLARATION, `${DRAFT_DECLARATION}\n${DRAFT_DECLARATION}`);
    expect(run(duplicated).output).toContain("carries 2 structured status declaration(s)");
    // Future owner instructions in fenced code are not present-tense claims.
    const future = mutateFiles(makeDraftFiles(), `${PACKET}/CHECKLIST.md`,
      "| Attestation Commit |",
      "```bash\nnpm publish ./lugas.tgz --tag beta\nnpm dist-tag ls lugas # beta -> " + CANDIDATE + "\n```\n| Attestation Commit |");
    expect(run(future).exitCode).toBe(0);
  });

  test("promotion claim is exempt only in future/conditional form (R1)", () => {
    // Past-tense promotion claims fail even with a valid declaration.
    for (const claim of ["Promoted to attested.", "Candidate was promoted to attested."]) {
      const files = mutateFiles(makeDraftFiles(), `${PACKET}/RELEASE_PACKET.md`,
        "Performance qualification inconclusive on this host.",
        `Performance qualification inconclusive on this host. ${claim}`);
      const r = run(files);
      expect(r.exitCode, claim).toBe(1);
      expect(r.output, claim).toContain('affirmative status claim "attested"');
    }
    // Explicit future/conditional promotion instructions pass.
    const conditional = mutateFiles(makeDraftFiles(), `${PACKET}/CHECKLIST.md`,
      "| Attestation Commit |",
      "Promote the CHANGELOG status to attested only after the gate exits 0 " +
        "with 0 blocking failures and 0 alerts. The status must be promoted " +
        "to attested only with that executed evidence.\n| Attestation Commit |");
    expect(run(conditional).exitCode).toBe(0);
    // Existing owner-only fenced publication commands still pass.
    const ownerCommands = mutateFiles(makeDraftFiles(), `${PACKET}/CHECKLIST.md`,
      "| Attestation Commit |",
      "```bash\nnpm publish ./lugas.tgz --tag beta\nnpm dist-tag ls lugas # beta -> " +
        CANDIDATE + "\n```\n| Attestation Commit |");
    expect(run(ownerCommands).exitCode).toBe(0);
  });

  test("declaration hidden in a fence or HTML comment does not count (R1)", () => {
    const fencedOnly = mutateFiles(makeDraftFiles(), `${PACKET}/README.md`,
      DRAFT_DECLARATION, "```md\n" + DRAFT_DECLARATION + "\n```");
    const fencedResult = run(fencedOnly);
    expect(fencedResult.exitCode).toBe(1);
    expect(fencedResult.output).toContain("carries 0 structured status declaration(s)");
    const commentOnly = mutateFiles(makeDraftFiles(), `${PACKET}/README.md`,
      DRAFT_DECLARATION, `<!-- ${DRAFT_DECLARATION} -->`);
    const commentResult = run(commentOnly);
    expect(commentResult.exitCode).toBe(1);
    expect(commentResult.output).toContain("carries 0 structured status declaration(s)");
    // A visible declaration plus a quoted fenced copy still counts once.
    const visiblePlusQuoted = mutateFiles(makeDraftFiles(), `${PACKET}/README.md`,
      DRAFT_DECLARATION,
      DRAFT_DECLARATION + "\n\n```md\n" + DRAFT_DECLARATION + "\n```");
    expect(run(visiblePlusQuoted).exitCode).toBe(0);
  });

  test("draft with zero-alert executed evidence must promote, not stay draft", () => {
    const files = mutateFiles(makeDraftFiles(), `${PACKET}/release-evidence.json`, '"alerts":3', '"alerts":0');
    expect(run(files).output).toContain("promote status to attested");
  });

  test("draft evidence variant passes only under draft with verification identity", () => {
    const files = makeDraftEvidenceFiles();
    expect(run(files).exitCode).toBe(0);
    // Same variant under a published heading is invalid.
    const published = mutateFiles(files, "CHANGELOG.md",
      "draft, candidate preparation only", "published 2026-12-13");
    expect(run(published).output).toContain("only valid under the exact draft");
  });

  test("draft evidence single-field mutations fail with the specific diagnostic (F2/F6)", () => {
    // Baseline valid fixture first: every mutation below changes one
    // field only, so the named diagnostic is the only possible cause.
    expect(run(makeDraftEvidenceFiles()).exitCode).toBe(0);
    const cases: [string, (e: Record<string, any>) => void, string][] = [
      // N4: each case below mutates exactly one field.
      ["success counter blockingFailures", (e) => { e.blockingFailures = 0; },
        "must not carry attestationCommit or success counters"],
      ["success counter alerts", (e) => { e.alerts = 0; },
        "must not carry attestationCommit or success counters"],
      ["blank reason", (e) => { e.perfGate.reason = " "; },
        "perfGate.reason must be non-empty after trim"],
      ["attemptRecord not a path", (e) => { e.perfGate.attemptRecord = "x"; },
        "perfGate.attemptRecord must be a docs/reports/*.md path"],
      ["zero gate exit with nonzero counters", (e) => { e.perfGate.attempt.gateExitCode = 0; },
        "gateExitCode=0 contradicts blockingFailures=4 alerts=3"],
      ["negative attempt alerts", (e) => { e.perfGate.attempt.alerts = -1; },
        "perfGate.attempt counters must be non-negative safe integers"],
      ["fractional attempt alerts", (e) => { e.perfGate.attempt.alerts = 0.5; },
        "perfGate.attempt counters must be non-negative safe integers"],
      ["missing attempt", (e) => { delete e.perfGate.attempt; },
        "perfGate.attempt must record the inconclusive attempt"],
      ["packageVersion drift", (e) => { e.packageVersion = "0.1.0-beta.7"; },
        `draft evidence package identity lugas@0.1.0-beta.7 != canonical lugas@${CANDIDATE}`],
      ["packageName drift", (e) => { e.packageName = "other"; },
        `draft evidence package identity other@${CANDIDATE} != canonical lugas@${CANDIDATE}`],
    ];
    for (const [label, mutateFn, diagnostic] of cases) {
      const r = run(mutateEvidence(mutateFn));
      expect(r.exitCode, label).toBe(1);
      expect(r.output, label).toContain(diagnostic);
    }
  });

  test("nested attempt gateExitCode cross-field invariants (N1)", () => {
    // These cases are inherently multi-field (exit code + counters) and
    // are kept out of the single-field table above on purpose (N4).
    const success = run(mutateEvidence((e) => {
      e.perfGate.attempt = { gateExitCode: 0, blockingFailures: 0, alerts: 0 };
    }));
    expect(success.exitCode).toBe(1);
    expect(success.output).toContain("nested attempt records zero-failure, zero-alert success");
    // Nonzero exit with zero counters: malformed/infrastructure failure,
    // distinctly diagnosed — never an executed success.
    const infra = run(mutateEvidence((e) => {
      e.perfGate.attempt = { gateExitCode: 1, blockingFailures: 0, alerts: 0 };
    }));
    expect(infra.exitCode).toBe(1);
    expect(infra.output).toContain("malformed/infrastructure-failure record, not an executed success");
    expect(infra.output).not.toContain("zero-failure, zero-alert success");
    // The recorded shape (nonzero exit, nonzero counters) passes.
    expect(run(makeDraftEvidenceFiles()).exitCode).toBe(0);
  });

  test("executed v2 counters must be non-negative safe integers (F2)", () => {
    for (const alerts of ["-1", "0.5"]) {
      const draft = mutateFiles(makeDraftFiles(), `${PACKET}/release-evidence.json`,
        '"alerts":3', `"alerts":${alerts}`);
      const r = run(draft);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("draft executed evidence counters must be non-negative safe integers");
      const attested = mutate(`${PACKET}/release-evidence.json`, '"alerts":0', `"alerts":${alerts}`);
      const r2 = run(attested);
      expect(r2.exitCode).toBe(1);
      expect(r2.output).toContain("executed evidence counters must be non-negative safe integers");
    }
  });

  test("builder allowlist: exactly one valid attested candidate section (F3)", () => {
    const v = CANDIDATE;
    expect(validateCandidateChangelogStatus(`## [${v}] — attested\n\n- x\n`, v)).toBeNull();
    expect(validateCandidateChangelogStatus(`## [${v}] — attested 2026-12-14\n\n- x\n`, v)).toBeNull();
    const rejected: [string, string][] = [
      ["missing", "## [Unreleased]\n\n- x\n"],
      ["exact draft", `## [${v}] — draft, candidate preparation only\n\n- x\n`],
      ["reworded draft", `## [${v}] — draft candidate, almost ready\n\n- x\n`],
      ["malformed attested suffix", `## [${v}] — attested, published 2026-12-14\n\n- x\n`],
      ["published", `## [${v}] — published 2026-12-14\n\n- x\n`],
      ["duplicate attested", `## [${v}] — attested 2026-12-14\n\n- x\n\n## [${v}] — attested 2026-12-14\n\n- y\n`],
      ["draft plus attested", `## [${v}] — draft, candidate preparation only\n\n- x\n\n## [${v}] — attested 2026-12-14\n\n- y\n`],
    ];
    for (const [label, changelog] of rejected) {
      expect(validateCandidateChangelogStatus(changelog, v), label).not.toBeNull();
    }
    expect(validateCandidateChangelogStatus(rejected[1]![1], v)).toContain("not attested");
    expect(validateCandidateChangelogStatus(rejected[5]![1], v)).toContain("exactly one");
  });

  test("builder ignores pseudo-headings in fences/comments, rejects draft body (R2)", () => {
    const v = CANDIDATE;
    // Attested heading only inside a fenced example: no candidate section.
    const fencedOnly =
      "## [Unreleased]\n\nExample of a future release heading:\n\n" +
      "```md\n## [" + v + "] — attested\n```\n";
    expect(validateCandidateChangelogStatus(fencedOnly, v)).toContain("exactly one");
    // Attested heading only inside an HTML comment: likewise absent.
    const commentOnly = `## [Unreleased]\n\n<!-- ## [${v}] — attested -->\n`;
    expect(validateCandidateChangelogStatus(commentOnly, v)).toContain("exactly one");
    // A real draft section is not rescued by a fenced attested example.
    const draftPlusExample =
      `## [${v}] — draft, candidate preparation only\n\n- x\n\n` +
      "```md\n## [" + v + "] — attested\n```\n";
    expect(validateCandidateChangelogStatus(draftPlusExample, v)).toContain("not attested");
    // Valid attested header over a contradictory draft declaration body.
    const contradictory = `## [${v}] — attested\n\n${DRAFT_DECLARATION}\n\n- x\n`;
    expect(validateCandidateChangelogStatus(contradictory, v))
      .toContain("contradictory draft declaration");
    // The same declaration quoted in a fence/comment is not the body.
    const quoted =
      `## [${v}] — attested\n\n- x\n\n` +
      "```md\n" + DRAFT_DECLARATION + "\n```\n" +
      `<!-- ${DRAFT_DECLARATION} -->\n`;
    expect(validateCandidateChangelogStatus(quoted, v)).toBeNull();
  });

});
