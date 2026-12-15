/**
 * Release evidence consistency checker (#451 S3).
 *
 * Read-only, offline, fail-closed. It proves the recorded release evidence
 * agrees with itself: one candidate version, manifests bound to it, support
 * claims backed by the compatibility matrix, source/attestation identity,
 * tarball digest, CHANGELOG status/dist-tag record, and explicit
 * pre- vs post-publication phase. A draft candidate (exact CHANGELOG
 * status "draft, candidate preparation only") is a supported PRE phase:
 * all identity/digest checks still apply, and every canonical draft
 * document (candidate CHANGELOG section, packet, checklist, packet
 * README) must carry exactly one structured status declaration —
 * draft; not qualified; not attested; not published; no dist-tag
 * applied — counted on visible Markdown only (a declaration hidden in
 * a fenced example or HTML comment does not count) — and no affirmative
 * status claim outside that declaration (future publication instructions
 * in fenced code are not present-tense claims, and a promotion-to-
 * attested phrase is exempt only inside an explicit future/conditional
 * construction; "promoted to attested" as a past claim fails). A
 * consistent draft
 * is truthful, not qualified. It does NOT query the registry, move
 * dist-tags, or decide publication — recorded dist-tag state is the state
 * documented at publication time, not live registry state.
 *
 * Exit codes (same contract as audit-release-branches.ts):
 *   0  no findings (a tree check may be INCONCLUSIVE in a shallow clone;
 *      it is reported as INCONCLUSIVE, never folded into PASS)
 *   1  findings: drift or invalid/missing recorded evidence
 *   2  checker could not run (bad arguments, unexpected I/O/tool failure);
 *      wins over findings
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { devNull } from "node:os";
import { join, resolve } from "node:path";

export type TreeProbe =
  | { status: "match" }
  | { status: "mismatch"; actualTree: string }
  | { status: "absent" }
  | { status: "missing-full" }
  | { status: "error"; reason: string };

export interface EvidenceResult {
  exitCode: 0 | 1 | 2;
  output: string;
}

const PACKET_DIR = "docs/releases/beta";
const REQUIRED_FILES = [
  "scripts/release/candidate-version.ts",
  "scripts/release/package-beta.ts",
  "scripts/release/build-beta-packet.ts",
  "package.json",
  "CHANGELOG.md",
  "README.md",
  "docs/compatibility.md",
  ".github/workflows/compatibility.yml",
  `${PACKET_DIR}/RELEASE_PACKET.md`,
  `${PACKET_DIR}/CHECKLIST.md`,
  `${PACKET_DIR}/README.md`,
  `${PACKET_DIR}/provenance.json`,
  `${PACKET_DIR}/release-evidence.json`,
  `${PACKET_DIR}/package-rehearsal.json`,
  `${PACKET_DIR}/inventory.json`,
  `${PACKET_DIR}/sbom.json`,
  `${PACKET_DIR}/SHA256SUMS`,
  "docs/reports/issues/CA-22.md",
  "docs/reports/issues/CA-26-verify-gate.md",
  "docs/reports/issues/451-release-branch-audit.md",
  "docs/reports/issues/451-ca22-installed-artifact.md",
] as const;

const RUNNER_PLATFORMS: Record<string, string> = {
  "ubuntu-latest": "Linux x86-64",
  "ubuntu-24.04": "Linux x86-64",
  "ubuntu-24.04-arm": "Linux arm64",
  "windows-latest": "Windows x64",
  "windows-2022": "Windows x64",
  "macos-latest": "macOS",
  "macos-14": "macOS",
  "macos-15": "macOS",
};
const PLATFORMS = ["Linux x86-64", "Linux arm64", "Windows x64", "macOS"] as const;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** The one structured draft status declaration every canonical draft
 * document must carry verbatim, exactly once. Structured (not prose
 * substring) so future publication instructions cannot satisfy or
 * contradict it by accident. */
const DRAFT_DECLARATION =
  "**Candidate status declaration:** `draft; not qualified; not attested; not published; no dist-tag applied`";

/**
 * Visible Markdown: fenced code blocks (``` / ~~~, including an
 * unterminated fence running to EOF) and HTML comments (including an
 * unterminated comment) are blanked line-for-line. Canonical status
 * content must be visible to a reader — a declaration or heading that
 * exists only inside a fenced example or a comment is not canonical,
 * and future owner instructions inside fences are not present-tense
 * claims. Line count is preserved so section structure stays aligned.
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

/** The structured declaration counts only as a visible line of its own
 * (up to 3 leading spaces, per Markdown block rules). */
const DRAFT_DECLARATION_LINE = new RegExp(
  `^ {0,3}${DRAFT_DECLARATION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
  "gm",
);

/**
 * Promotion-to-attested is exempt from the affirmative scan ONLY inside
 * an explicit future/conditional construction — the forms the canonical
 * documents actually need:
 *   - conditional marker first: "must go green only with … status
 *     promoted to attested", "requires … CHANGELOG status promoted
 *     from draft to attested", "will be promoted to attested";
 *   - imperative first: "promote the status to attested only after …".
 * The span between marker and promotion phrase may not itself contain a
 * status claim word or a past-tense assertion (was / has been / already),
 * so the exemption cannot swallow an affirmative claim. A bare
 * "Promoted to attested." or "Candidate was promoted to attested." has
 * no conditional marker and is scanned as the claim it is.
 */
const PROMOTION_PHRASE = String.raw`promot\w*\s+(?:(?:from\s+draft|(?:the\s+)?(?:CHANGELOG\s+)?status|draft)\s+)?to\s+attested`;
const CONDITIONAL_PROMOTION = new RegExp(
  String.raw`\b(?:only\s+(?:with|after|when|once)|requires?|must|will|would|should|shall)\b` +
    String.raw`(?:(?!\b(?:qualified|attested|published|was|already)\b)(?!\bhas\s+been\b)` +
    String.raw`(?!\bqualification\s+(?:passed|succeeded|completed?)\b)` +
    String.raw`(?!\bpublication\s+(?:complete|completed|done)\b)` +
    String.raw`(?!\bdist-tag\s+(?:applied|moved|set|assigned|updated)\b)(?!beta\s*->)(?:[^.\n]|\.(?=\d))){0,320}?` +
    String.raw`\b${PROMOTION_PHRASE}\b`,
  "gi",
);
const IMPERATIVE_PROMOTION = new RegExp(
  String.raw`\bpromot(?:e|ing|ion)\s+(?:(?:from\s+draft|(?:the\s+)?(?:CHANGELOG\s+)?status|draft)\s+)?to\s+attested\b` +
    String.raw`(?=(?:(?!\b(?:qualified|published)\b)[^.;\n]){0,80}?\bonly\s+(?:after|when|once|with)\b)`,
  "gi",
);

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

class Checker {
  lines: string[] = [];
  pass = 0;
  findings = 0;
  inconclusive = 0;
  errors = 0;

  ok(code: string, detail: string): void {
    this.pass++;
    this.lines.push(`PASS ${code} ${detail}`);
  }
  finding(code: string, detail: string): void {
    this.findings++;
    this.lines.push(`FINDING ${code} ${detail}`);
  }
  inconcl(code: string, detail: string): void {
    this.inconclusive++;
    this.lines.push(`INCONCLUSIVE ${code} ${detail}`);
  }
  error(code: string, detail: string): void {
    this.errors++;
    this.lines.push(`ERROR ${code} ${detail}`);
  }
  result(): EvidenceResult {
    const exitCode = this.errors > 0 ? 2 : this.findings > 0 ? 1 : 0;
    const status =
      exitCode === 2 ? "ERROR" : exitCode === 1 ? "FINDINGS" : this.inconclusive > 0 ? "INCONCLUSIVE" : "PASS";
    this.lines.push(
      `SUMMARY ${status} pass=${this.pass} findings=${this.findings} inconclusive=${this.inconclusive} errors=${this.errors}`,
    );
    return { exitCode, output: `${this.lines.join("\n")}\n` };
  }
}

function text(files: Map<string, Uint8Array>, path: string): string | undefined {
  const bytes = files.get(path);
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function json(
  c: Checker,
  files: Map<string, Uint8Array>,
  path: string,
): Record<string, unknown> | undefined {
  const raw = text(files, path);
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      c.finding("manifest", `${path} is not a JSON object`);
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    c.finding("manifest", `${path} is not valid JSON`);
    return undefined;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function platformsIn(segment: string): string[] {
  return PLATFORMS.filter((p) => segment.includes(p));
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** Minimal read-only ustar reader: exactly one regular package/package.json. */
function tarballPackageJson(tarball: Uint8Array): Record<string, unknown> | undefined {
  let raw: Buffer;
  try {
    raw = gunzipSync(tarball);
  } catch {
    return undefined;
  }
  let found: Record<string, unknown> | undefined;
  for (let offset = 0; offset + 512 <= raw.length; ) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      // Trailing non-zero data after the end marker is an ambiguous archive.
      return raw.subarray(offset).every((b) => b === 0) ? found : undefined;
    }
    const stored = Number.parseInt(header.subarray(148, 156).toString("ascii").trim(), 8);
    const computed = header.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 0x20 : b), 0);
    if (!Number.isFinite(stored) || stored !== computed) return undefined;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").trim(), 8);
    const type = String.fromCharCode(header[156]!);
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > raw.length) return undefined;
    const fullName = prefix ? `${prefix}/${name}` : name;
    if (fullName === "package/package.json") {
      if (found !== undefined || (type !== "0" && type !== "\0")) return undefined;
      try {
        const parsed: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            raw.subarray(offset + 512, offset + 512 + size),
          ),
        );
        if (typeof parsed !== "object" || parsed === null) return undefined;
        found = parsed as Record<string, unknown>;
      } catch {
        return undefined;
      }
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return found;
}

/**
 * Pure core: `files` maps repo-relative paths to raw bytes and must include
 * every regular file under docs/releases/beta/ (for SHA256SUMS coverage).
 * `probeTree` is consulted only when a well-formed source commit and tree
 * hash are recorded; it must not fetch.
 */
export function checkEvidence(
  files: Map<string, Uint8Array>,
  probeTree: (sourceCommit: string, recordedTree: string) => TreeProbe,
): EvidenceResult {
  const c = new Checker();
  for (const path of REQUIRED_FILES) {
    if (!files.has(path)) c.finding("missing-file", `${path} is required evidence`);
    else if (text(files, path) === undefined) {
      c.finding("malformed-file", `${path} is not valid UTF-8 text`);
    }
  }

  // 1. Single candidate version; packager and packet builder consume it.
  const candidateSource = text(files, "scripts/release/candidate-version.ts") ?? "";
  const declarations = [
    ...candidateSource.matchAll(/export\s+const\s+CANDIDATE_VERSION\s*=\s*"([^"]+)"/g),
  ];
  let candidate: string | undefined;
  if (declarations.length !== 1) {
    c.finding(
      "candidate-version",
      `expected exactly one CANDIDATE_VERSION declaration, found ${declarations.length}`,
    );
  } else if (!SEMVER.test(declarations[0]![1]!)) {
    c.finding("candidate-version", `CANDIDATE_VERSION is not valid semver: ${declarations[0]![1]}`);
  } else {
    candidate = declarations[0]![1]!;
    c.ok("candidate-version", `candidate=${candidate}`);
  }
  for (const path of ["scripts/release/package-beta.ts", "scripts/release/build-beta-packet.ts"]) {
    const source = text(files, path);
    if (source === undefined) continue;
    const imports = /import\s*\{[^}]*\bCANDIDATE_VERSION\b[^}]*\}\s*from\s*"\.\/candidate-version"/.test(source);
    const uses = [...source.matchAll(/\bCANDIDATE_VERSION\b/g)].length;
    const hardcoded =
      /(?:const|let|var)\s+\w*VERSION\w*\s*=\s*["'`]\d+\.\d+\.\d+/.test(source) ||
      /(?:\.version|version)\s*[:=]\s*["'`]\d+\.\d+\.\d+/.test(source);
    if (!imports || uses < 2) {
      c.finding("candidate-version", `${path} does not import and use CANDIDATE_VERSION`);
    } else if (hardcoded) {
      c.finding("candidate-version", `${path} hardcodes a version literal in the version path`);
    } else {
      c.ok("candidate-version", `${path} consumes CANDIDATE_VERSION`);
    }
  }
  if (candidate === undefined) return c.result();

  // 2. Manifests vs package.
  const provenance = json(c, files, `${PACKET_DIR}/provenance.json`);
  const evidence = json(c, files, `${PACKET_DIR}/release-evidence.json`);
  const rehearsal = json(c, files, `${PACKET_DIR}/package-rehearsal.json`);
  const inventory = json(c, files, `${PACKET_DIR}/inventory.json`);
  const sbom = json(c, files, `${PACKET_DIR}/sbom.json`);
  const rootPkg = json(c, files, "package.json");
  const manifestVersions: [string, unknown][] = [
    [`${PACKET_DIR}/provenance.json packageVersion`, provenance?.packageVersion],
    [`${PACKET_DIR}/inventory.json version`, inventory?.version],
    [`${PACKET_DIR}/sbom.json packageVersion`, sbom?.packageVersion],
  ];
  for (const [label, value] of manifestVersions) {
    if (value === candidate) c.ok("manifest", `${label}=${candidate}`);
    else c.finding("manifest", `${label}=${String(value)} != candidate ${candidate}`);
  }
  if (rootPkg !== undefined) {
    const workspace = rootPkg.private === true && rootPkg.version === "0.0.0";
    if (workspace || rootPkg.version === candidate) {
      c.ok("manifest", `package.json ${workspace ? "private workspace 0.0.0 (staged version is candidate)" : `version=${candidate}`}`);
    } else {
      c.finding("manifest", `package.json version=${String(rootPkg.version)} private=${String(rootPkg.private)} is neither private 0.0.0 nor candidate`);
    }
  }
  const tarballPath = `${PACKET_DIR}/lugas-${candidate}.tgz`;
  const tarball = files.get(tarballPath);
  if (tarball === undefined) c.finding("manifest", `${tarballPath} missing from packet`);
  else c.ok("manifest", `${tarballPath} present (${tarball.length} bytes)`);

  if (tarball !== undefined) {
    const inner = tarballPackageJson(tarball);
    if (inner === undefined) {
      c.finding("manifest", `${tarballPath} is not a readable gzip tar with package/package.json`);
    } else if (inner.name === "lugas" && inner.version === candidate) {
      c.ok("manifest", `tarball internal package/package.json lugas@${candidate}`);
    } else {
      c.finding("manifest", `tarball internal identity ${String(inner.name)}@${String(inner.version)} != lugas@${candidate}`);
    }
  }

  // 3. Support claims vs compatibility matrix.
  const workflow = text(files, ".github/workflows/compatibility.yml") ?? "";
  const osMatch = workflow.match(/^\s*os:\s*\[([^\]]+)\]/m);
  if (/^\s*(?:include|exclude):/m.test(workflow)) {
    c.finding("support-matrix", "compatibility.yml matrix include/exclude is unsupported — extend the parser, do not guess effective coverage");
  }
  let matrix: string[] | undefined;
  if (osMatch === null) {
    c.finding("support-matrix", "compatibility.yml has no parseable os: [...] matrix");
  } else {
    const runners = osMatch[1]!.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    const unknown = runners.filter((r) => !(r in RUNNER_PLATFORMS));
    if (unknown.length > 0) {
      c.finding("support-matrix", `unknown runner(s) ${unknown.join(",")} — extend the explicit mapping, do not guess`);
    } else {
      matrix = [...new Set(runners.map((r) => RUNNER_PLATFORMS[r]!))];
      c.ok("support-matrix", `matrix=${matrix.join("|")}`);
    }
  }
  if (matrix !== undefined) {
    const readme = text(files, "README.md") ?? "";
    const readmeLine = readme.split("\n").find((l) => l.includes("Verified matrix"));
    const packet = text(files, `${PACKET_DIR}/RELEASE_PACKET.md`) ?? "";
    const packetLine = packet.split("\n").find((l) => l.includes("Supported Platforms:"));
    const compat = text(files, "docs/compatibility.md") ?? "";
    const compatHeader = compat.split("\n").find((l) => l.startsWith("|") && l.includes("Linux x86-64"));
    const claims: [string, string | undefined][] = [
      ["README.md verified-matrix line", readmeLine],
      ["RELEASE_PACKET.md Supported Platforms", packetLine?.split(". ")[0]],
      ["docs/compatibility.md matrix header", compatHeader],
    ];
    for (const [label, segment] of claims) {
      if (segment === undefined) {
        c.finding("support-claim", `${label} missing — claim block must stay parseable`);
      } else if (
        ["FreeBSD", "OpenBSD", "NetBSD", "Android", "iOS", "Solaris", "AIX", "Haiku", "Windows arm64", "Linux riscv64", "Linux ppc64", "macOS x64"].some((p) =>
          segment.includes(p),
        )
      ) {
        c.finding("support-claim", `${label} claims a platform outside the known matrix set`);
      } else if (sameSet(platformsIn(segment), matrix)) {
        c.ok("support-claim", `${label} matches matrix`);
      } else {
        c.finding("support-claim", `${label} claims [${platformsIn(segment).join("|")}] != matrix [${matrix.join("|")}]`);
      }
    }
    // Exclusion statements must not deny a matrix platform.
    for (const [label, doc] of [["RELEASE_PACKET.md", packet], ["docs/compatibility.md", compat]] as const) {
      for (const platform of PLATFORMS) {
        const excluded = new RegExp(`${platform} is not (?:part|matrix-verified|claimed)`).test(doc);
        if (excluded && matrix.includes(platform)) {
          c.finding("support-claim", `${label} excludes ${platform} but the matrix verifies it`);
        }
      }
    }
  }

  // 4. Source / attestation identity and recorded tree.
  const packet = text(files, `${PACKET_DIR}/RELEASE_PACKET.md`) ?? "";
  const packetReadme = text(files, `${PACKET_DIR}/README.md`) ?? "";
  const checklist = text(files, `${PACKET_DIR}/CHECKLIST.md`) ?? "";
  const grab = (doc: string, re: RegExp): string | undefined => {
    const all = [...doc.matchAll(new RegExp(re.source, "g"))].map((m) => m[1]);
    const unique = [...new Set(all)];
    return unique.length === 1 ? unique[0] : unique.length === 0 ? undefined : `conflicting:${unique.join(",")}`;
  };
  const sourceCopies: [string, unknown][] = [
    ["provenance.sourceCommit", provenance?.sourceCommit],
    ["release-evidence.packageSourceCommit", evidence?.packageSourceCommit],
    ["package-rehearsal.packageSourceCommit", rehearsal?.packageSourceCommit],
    ["RELEASE_PACKET Package Source Commit", grab(packet, /Package Source Commit:\*\*\s*`([^`]+)`/)],
    ["packet README Package source", grab(packetReadme, /Package source \| `([^`]+)`/)],
    ["CHECKLIST Package Source Commit", grab(checklist, /Package Source Commit \| `([^`]+)`/)],
  ];
  const sourceValues = new Set(sourceCopies.map(([, v]) => String(v)));
  const sourceCommit = sourceCopies[0]![1];
  if (sourceValues.size === 1 && typeof sourceCommit === "string" && FULL_SHA.test(sourceCommit)) {
    c.ok("source-identity", `sourceCommit=${sourceCommit} (${sourceCopies.length} copies agree)`);
  } else {
    c.finding("source-identity", `source commit copies disagree or malformed: ${sourceCopies.map(([l, v]) => `${l}=${String(v)}`).join(" ")}`);
  }
  // Draft evidence variant (perf gate inconclusive, no executed record):
  // the second identity is a verification commit, never an attestation.
  const isDraftEvidence = evidence?.format === "lugas-release-evidence-draft-v1";
  const attestationCopies: [string, unknown][] = isDraftEvidence
    ? [
        ["release-evidence.verificationCommit", evidence?.verificationCommit],
        ["RELEASE_PACKET Verification Commit", grab(packet, /Verification Commit:\*\*\s*`([^`]+)`/)],
        ["packet README Verification commit", grab(packetReadme, /Verification commit \| `([^`]+)`/)],
        ["CHECKLIST Verification Commit", grab(checklist, /Verification Commit \| `([^`]+)`/)],
      ]
    : [
        ["release-evidence.attestationCommit", evidence?.attestationCommit],
        ["RELEASE_PACKET Attestation Commit", grab(packet, /Attestation Commit:\*\*\s*`([^`]+)`/)],
        ["packet README Attestation commit", grab(packetReadme, /Attestation commit \| `([^`]+)`/)],
        ["CHECKLIST Attestation Commit", grab(checklist, /Attestation Commit \| `([^`]+)`/)],
      ];
  const attestationValues = new Set(attestationCopies.map(([, v]) => String(v)));
  const attestation = attestationCopies[0]![1];
  if (attestationValues.size === 1 && typeof attestation === "string" && FULL_SHA.test(attestation)) {
    c.ok("source-identity", `${isDraftEvidence ? "verificationCommit" : "attestationCommit"}=${attestation} (${attestationCopies.length} copies agree)`);
  } else {
    c.finding("source-identity", `attestation copies disagree or malformed: ${attestationCopies.map(([l, v]) => `${l}=${String(v)}`).join(" ")}`);
  }
  const recordedTree = provenance?.gitTreeHash;
  if (typeof recordedTree !== "string" || !FULL_SHA.test(recordedTree)) {
    c.finding("source-identity", `provenance.gitTreeHash malformed: ${String(recordedTree)}`);
  } else if (typeof sourceCommit === "string" && FULL_SHA.test(sourceCommit)) {
    const probe = probeTree(sourceCommit, recordedTree);
    if (probe.status === "match") c.ok("tree", `gitTreeHash=${recordedTree} verified against local object`);
    else if (probe.status === "mismatch") c.finding("tree", `recorded tree ${recordedTree} != local object tree ${probe.actualTree}`);
    else if (probe.status === "absent") c.inconcl("tree", `source object ${sourceCommit} unavailable in shallow clone — recorded gitTreeHash=${recordedTree} not object-verified`);
    else if (probe.status === "missing-full") c.finding("tree", `source object ${sourceCommit} missing from a full clone — recorded tree cannot be verified`);
    else c.error("tree", `tree probe failed: ${probe.reason}`);
  }

  // 5. Digests: tarball bytes, evidence copies, SHA256SUMS coverage.
  let tarballDigest: string | undefined;
  if (tarball !== undefined) {
    tarballDigest = sha256(tarball);
    const digestCopies: [string, unknown][] = [
      ["release-evidence.tarballSha256", evidence?.tarballSha256],
      ["package-rehearsal.tarballSha256", rehearsal?.tarballSha256],
      ["packet README Tarball SHA-256", grab(packetReadme, /Tarball SHA-256 \| `([^`]+)`/)],
    ];
    for (const [label, value] of digestCopies) {
      if (value === tarballDigest) c.ok("digest", `${label} matches tarball bytes`);
      else c.finding("digest", `${label}=${String(value)} != tarball sha256 ${tarballDigest}`);
    }
  }
  const sumsRaw = text(files, `${PACKET_DIR}/SHA256SUMS`);
  if (sumsRaw !== undefined) {
    const entries = new Map<string, string>();
    let malformed = false;
    for (const line of sumsRaw.split("\n").filter((l) => l.trim() !== "")) {
      const m = line.match(/^([0-9a-f]{64}) [ *](.+)$/);
      if (m === null) { malformed = true; c.finding("digest", `SHA256SUMS malformed line: ${line.slice(0, 80)}`); continue; }
      const name = m[2]!;
      if (name.startsWith("/") || name.split("/").includes("..")) {
        malformed = true; c.finding("digest", `SHA256SUMS unsafe path: ${name}`); continue;
      }
      if (entries.has(name)) { malformed = true; c.finding("digest", `SHA256SUMS duplicate entry: ${name}`); }
      entries.set(name, m[1]!);
    }
    const packetFiles = [...files.keys()]
      .filter((p) => p.startsWith(`${PACKET_DIR}/`) && p !== `${PACKET_DIR}/SHA256SUMS`)
      .map((p) => p.slice(PACKET_DIR.length + 1))
      .sort();
    const covered = [...entries.keys()].sort();
    if (!sameSet(packetFiles, covered)) {
      c.finding("digest", `SHA256SUMS coverage [${covered.join(",")}] != packet files [${packetFiles.join(",")}]`);
    } else if (!malformed) {
      c.ok("digest", `SHA256SUMS covers exactly ${covered.length} packet files`);
    }
    for (const [name, expected] of entries) {
      const bytes = files.get(`${PACKET_DIR}/${name}`);
      if (bytes === undefined) c.finding("digest", `SHA256SUMS entry ${name} has no file`);
      else if (sha256(bytes) !== expected) c.finding("digest", `${name} bytes do not match SHA256SUMS`);
    }
    if (tarballDigest !== undefined && entries.get(`lugas-${candidate}.tgz`) === tarballDigest) {
      c.ok("digest", "SHA256SUMS tarball entry matches tarball bytes");
    }
  }

  // 6. CHANGELOG status, dist-tag record, and phase separation.
  const changelog = text(files, "CHANGELOG.md") ?? "";
  // Headings inside fenced examples or HTML comments are not sections.
  const sections = visibleMarkdown(changelog).split(/^ {0,3}## /m).slice(1);
  const unreleased = sections.filter((s) => s.startsWith("[Unreleased]"));
  if (unreleased.length !== 1) c.finding("changelog", `expected exactly one [Unreleased] section, found ${unreleased.length}`);
  else c.ok("changelog", `[Unreleased] present (${unreleased[0]!.trim().split("\n").length} lines; may be empty)`);
  const candidateSections = sections.filter((s) => s.startsWith(`[${candidate}]`));
  let changelogPhase: "POST" | "PRE" | undefined;
  let changelogStatus: string | undefined;
  if (candidateSections.length !== 1) {
    c.finding("changelog", `expected exactly one [${candidate}] section, found ${candidateSections.length}`);
  } else {
    const section = candidateSections[0]!;
    const header = section.split("\n")[0]!.trim();
    // Draft is an exact status, not a substring: only the full
    // "draft, candidate preparation only" header is recognized; any other
    // draft wording is an unrecognized status and fails closed.
    const statusWord = header.match(/—\s*(\w+)/)?.[1]?.toLowerCase();
    const status =
      header === `[${candidate}] — draft, candidate preparation only`
        ? "draft"
        : statusWord === "draft"
          ? undefined // reworded/suffixed draft: unrecognized, never a fallback
          : statusWord;
    changelogStatus = status;
    const bullets = section.split("\n").filter((l) => /^\s*- \S/.test(l));
    if (bullets.length === 0) {
      c.finding("changelog", `[${candidate}] section records no changes — candidate fixes must be listed`);
    } else {
      c.ok("changelog", `[${candidate}] section lists ${bullets.length} change bullet(s)`);
      const candidateIssues = new Set([...section.matchAll(/\bCA-\d+\b/g)].map((m) => m[0]));
      const unreleasedIssues = new Set(
        [...(unreleased[0] ?? "").matchAll(/\bCA-\d+\b/g)].map((m) => m[0]),
      );
      for (const issue of candidateIssues) {
        if (unreleasedIssues.has(issue)) {
          c.finding("changelog", `${issue} is claimed in both [Unreleased] and [${candidate}]`);
        }
      }
    }
    if (status === undefined || !["published", "attested", "superseded", "draft"].includes(status)) {
      c.finding("changelog", `[${candidate}] header status is missing or unrecognized: ${header}`);
    } else if (status === "published") {
      changelogPhase = "POST";
      if (tarballDigest !== undefined && section.includes(tarballDigest)) {
        c.ok("changelog", `[${candidate}] published section carries the tarball sha256`);
      } else {
        c.finding("changelog", `[${candidate}] published section lacks the full tarball sha256`);
      }
      const betaTag =
        section.split(/(?<=[.!])\s+/).some((sentence) => /`beta`\s+dist-tag/.test(sentence) && new RegExp(`(?<![0-9A-Za-z.-])v?${candidate.replaceAll(".", "\\.")}(?![0-9A-Za-z.-])`).test(sentence)) ||
        new RegExp(`beta\\s*->\\s*\`?${candidate.replaceAll(".", "\\.")}`).test(section);
      if (betaTag) c.ok("dist-tag", `recorded at publication: beta -> ${candidate}`);
      else c.finding("dist-tag", `[${candidate}] published section does not record beta -> ${candidate}`);
      const latest = section.match(/`latest`\s+stays at\s+`([^`]+)`/)?.[1]
        ?? section.match(/latest\s*->\s*`?([\d][\w.-]*)/)?.[1];
      if (latest === undefined) {
        c.finding("dist-tag", `[${candidate}] published section does not record the latest dist-tag state`);
      } else if (!SEMVER.test(latest)) {
        c.finding("dist-tag", `recorded latest value is not valid semver: ${latest}`);
      } else if (latest === candidate && !/latest[^.]*\bpromoted\b|\bpromoted\b[^.]*latest/i.test(section)) {
        c.finding("dist-tag", `latest recorded as ${candidate} without an explicit promotion statement`);
      } else {
        c.ok("dist-tag", `recorded at publication: latest -> ${latest} (documented state, not live registry)`);
      }
    } else if (status === "draft") {
      // Draft candidate: identity/digest checks above already applied.
      // Draft must be explicit and must not claim qualification,
      // publication, or an applied dist-tag anywhere canonical.
      changelogPhase = "PRE";
      const candidateRe = candidate.replaceAll(".", "\\.");
      const canonicalDocs: [string, string][] = [
        ["CHANGELOG section", section],
        ["RELEASE_PACKET.md", packet],
        ["CHECKLIST.md", checklist],
        ["packet README", packetReadme],
      ];
      // F1/R1: exactly one structured declaration per canonical
      // document, counted on visible Markdown only — a declaration
      // inside a fenced example or an HTML comment does not count.
      for (const [label, doc] of canonicalDocs) {
        const declarations = [...visibleMarkdown(doc).matchAll(DRAFT_DECLARATION_LINE)].length;
        if (declarations === 1) {
          c.ok("changelog", `[${candidate}] draft: ${label} carries the structured status declaration (not qualified, not attested, not published, no dist-tag applied)`);
        } else {
          c.finding("changelog", `[${candidate}] draft but ${label} carries ${declarations} structured status declaration(s), expected exactly 1: ${DRAFT_DECLARATION}`);
        }
      }
      // F1/R1: reject affirmative status claims anywhere canonical,
      // outside the declaration itself. The scan runs on visible
      // Markdown (fenced future owner instructions and HTML comments
      // are not present-tense claims); negations, the recorded
      // unpublished provenance flag, and promotion-to-attested phrases
      // inside explicit future/conditional constructions only are
      // stripped first. A past-tense promotion claim is not exempt.
      const affirmativeClaim = (doc: string): string | undefined => {
        const stripped = visibleMarkdown(doc)
          .replaceAll(DRAFT_DECLARATION, " ")
          .replace(/publishedToRegistry\W{0,4}false/gi, " ")
          .replace(/\bnot (?:yet )?(?:qualified|attested|published)\b/gi, " ")
          .replace(/\bnever (?:tagged or )?(?:qualified|attested|published)\b/gi, " ")
          .replace(/\bno dist-tag applied\b/gi, " ")
          .replace(/\bun(?:qualified|published)\b/gi, " ")
          .replace(CONDITIONAL_PROMOTION, " ")
          .replace(IMPERATIVE_PROMOTION, " ");
        const word =
          stripped.match(/\b(?:qualified|attested|published)\b/i) ??
          stripped.match(/\bqualification (?:passed|succeeded|completed?)\b/i) ??
          stripped.match(/\bpublication (?:complete|completed|done)\b/i) ??
          stripped.match(/\bdist-tag (?:applied|moved|set|assigned|updated)\b/i) ??
          stripped.match(new RegExp(`beta\\s*->\\s*\`?${candidateRe}`));
        if (word !== null) return word[0];
        const betaTagSentence = stripped
          .split(/(?<=[.!])\s+/)
          .some((sentence) => /`beta`\s+dist-tag/.test(sentence) && new RegExp(`(?<![0-9A-Za-z.-])v?${candidateRe}(?![0-9A-Za-z.-])`).test(sentence));
        return betaTagSentence ? "`beta` dist-tag record" : undefined;
      };
      let affirmativeFound = false;
      for (const [label, doc] of canonicalDocs) {
        const claim = affirmativeClaim(doc);
        if (claim !== undefined) {
          affirmativeFound = true;
          c.finding("changelog", `[${candidate}] draft but ${label} contains affirmative status claim "${claim}" — draft is not qualified, not attested, not published, with no dist-tag applied`);
        }
      }
      if (!affirmativeFound) {
        c.ok("changelog", `[${candidate}] draft: no affirmative qualified/attested/published/dist-tag claim in canonical documents`);
      }
      if (provenance?.publishedToRegistry !== false) {
        c.finding("changelog", `[${candidate}] draft requires provenance.publishedToRegistry=false`);
      }
      // Evidence disposition must match draft: either an executed v2
      // record whose alerts make qualification inconclusive (stated in
      // the packet), or the explicit draft variant. A zero-alert executed
      // record qualifies — promote the status instead of staying draft.
      if (isDraftEvidence) {
        const perfGate = evidence?.perfGate as
          | { status?: unknown; reason?: unknown; attemptRecord?: unknown; attempt?: unknown }
          | undefined;
        const attempt =
          typeof perfGate?.attempt === "object" && perfGate.attempt !== null && !Array.isArray(perfGate.attempt)
            ? (perfGate.attempt as Record<string, unknown>)
            : undefined;
        if (evidence?.packageName !== "lugas" || evidence?.packageVersion !== candidate) {
          c.finding("changelog", `draft evidence package identity ${String(evidence?.packageName)}@${String(evidence?.packageVersion)} != canonical lugas@${candidate}`);
        } else if (evidence?.status !== "draft" || perfGate?.status !== "inconclusive") {
          c.finding("changelog", "draft evidence must record status=draft and perfGate.status=inconclusive");
        } else if (typeof perfGate.reason !== "string" || perfGate.reason.trim().length === 0) {
          c.finding("changelog", "draft evidence perfGate.reason must be non-empty after trim");
        } else if (
          typeof perfGate.attemptRecord !== "string" ||
          !/^docs\/reports\/[A-Za-z0-9._/-]+\.md$/.test(perfGate.attemptRecord) ||
          perfGate.attemptRecord.split("/").includes("..")
        ) {
          c.finding("changelog", `draft evidence perfGate.attemptRecord must be a docs/reports/*.md path, got ${String(perfGate.attemptRecord)}`);
        } else if (evidence?.attestationCommit !== undefined || evidence?.blockingFailures !== undefined || evidence?.alerts !== undefined) {
          c.finding("changelog", "draft evidence must not carry attestationCommit or success counters — inconclusive is not executed");
        } else if (attempt === undefined) {
          c.finding("changelog", "draft evidence perfGate.attempt must record the inconclusive attempt as an object");
        } else if (
          !isNonNegativeSafeInteger(attempt.gateExitCode) ||
          !isNonNegativeSafeInteger(attempt.blockingFailures) ||
          !isNonNegativeSafeInteger(attempt.alerts)
        ) {
          c.finding("changelog", `draft evidence perfGate.attempt counters must be non-negative safe integers: gateExitCode=${String(attempt.gateExitCode)} blockingFailures=${String(attempt.blockingFailures)} alerts=${String(attempt.alerts)}`);
        } else if (
          attempt.gateExitCode === 0 &&
          (attempt.blockingFailures > 0 || attempt.alerts > 0)
        ) {
          // N1 cross-field invariant: blocking failures/alerts make the
          // gate exit nonzero; a zero exit cannot carry nonzero counters.
          c.finding("changelog", `draft evidence nested attempt gateExitCode=0 contradicts blockingFailures=${attempt.blockingFailures} alerts=${attempt.alerts} — a gate with blocking failures or alerts exits nonzero; the recorded attempt is internally inconsistent`);
        } else if (
          attempt.gateExitCode !== 0 &&
          attempt.blockingFailures === 0 &&
          attempt.alerts === 0
        ) {
          // N1: nonzero exit with zero counters is a malformed or
          // infrastructure-failure record, not an executed success —
          // named distinctly so it is never read as qualification.
          c.finding("changelog", `draft evidence nested attempt gateExitCode=${attempt.gateExitCode} with zero blocking failures and zero alerts is a malformed/infrastructure-failure record, not an executed success — record the actual gate counters for the inconclusive attempt`);
        } else if (attempt.blockingFailures === 0 && attempt.alerts === 0) {
          c.finding("changelog", "draft evidence nested attempt records zero-failure, zero-alert success — that contradicts inconclusive; promote status to attested with executed evidence instead of staying draft");
        } else {
          c.ok("changelog", `[${candidate}] draft evidence inconclusive: ${perfGate.reason.trim()}`);
        }
      } else if (evidence?.format !== "lugas-release-evidence-v2") {
        c.finding("changelog", `release evidence format ${String(evidence?.format)} is neither executed v2 nor draft v1`);
      } else if (
        (evidence?.packageName !== undefined && evidence.packageName !== "lugas") ||
        (evidence?.packageVersion !== undefined && evidence.packageVersion !== candidate)
      ) {
        c.finding("changelog", `executed evidence package identity ${String(evidence?.packageName)}@${String(evidence?.packageVersion)} != canonical lugas@${candidate}`);
      } else if (!isNonNegativeSafeInteger(evidence?.blockingFailures) || !isNonNegativeSafeInteger(evidence?.alerts)) {
        c.finding("changelog", `draft executed evidence counters must be non-negative safe integers: blockingFailures=${String(evidence?.blockingFailures)} alerts=${String(evidence?.alerts)}`);
      } else if (evidence.blockingFailures !== 0) {
        c.finding("changelog", `draft executed evidence records ${evidence.blockingFailures} blocking failure(s) — draft disposition requires blockingFailures=0 with alerts making qualification inconclusive, or the draft variant`);
      } else if (evidence.alerts === 0) {
        c.finding("changelog", `[${candidate}] draft but executed evidence has 0 alerts — promote status to attested or record the blocker`);
      } else if (!/inconclusive/i.test(packet)) {
        c.finding("changelog", `[${candidate}] draft evidence has ${evidence.alerts} alert(s) but RELEASE_PACKET does not state inconclusive`);
      } else {
        c.ok("changelog", `[${candidate}] draft: executed evidence ${evidence.alerts} alert(s), qualification inconclusive, not qualified`);
      }
      if (tarballDigest !== undefined) {
        const mentioned = [...section.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
        if (mentioned.length > 0 && !mentioned.includes(tarballDigest)) {
          c.finding("changelog", `[${candidate}] section cites a sha256 that is not the tarball digest`);
        }
      }
    } else if (/\bPublished\b[^\n]*\bdist-tag\b/.test(section) || /\bPublished \d{4}-/.test(section)) {
      c.finding("changelog", `[${candidate}] header status=${status} contradicts a published record in the section`);
      changelogPhase = "PRE";
    } else {
      changelogPhase = "PRE";
      c.ok("changelog", `[${candidate}] status=${status} (not published)`);
      if (tarballDigest !== undefined) {
        const mentioned = [...section.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
        if (mentioned.length > 0 && !mentioned.includes(tarballDigest)) {
          c.finding("changelog", `[${candidate}] section cites a sha256 that is not the tarball digest`);
        }
      }
    }
  }
  if (!checklist.includes(`v${candidate}`)) {
    c.finding("phase", `CHECKLIST title does not bind candidate ${candidate}`);
  }
  const publishedToRegistry = provenance?.publishedToRegistry;
  if (typeof publishedToRegistry !== "boolean") {
    c.finding("phase", `provenance.publishedToRegistry must be boolean, got ${String(publishedToRegistry)}`);
  } else if (!publishedToRegistry) {
    const labels: [string, boolean][] = [
      ["CHECKLIST title is Pre-Publication", /Pre-Publication Checklist/.test(checklist)],
      ["RELEASE_PACKET states publication gated", /Publication remains strictly gated/.test(packet)],
      ["packet README states DO NOT PUBLISH", /DO NOT PUBLISH/.test(packetReadme)],
      ["packet README states owner publication pending", /owner publication pending/.test(packetReadme)],
    ];
    for (const [label, present] of labels) {
      if (present) c.ok("phase", `packet=PRE ${label}`);
      else c.finding("phase", `packet=PRE but ${label} is missing — pre-publication phase must be explicit`);
    }
    if (changelogPhase !== undefined) {
      c.ok("phase", `packet snapshot PRE coexists with CHANGELOG ${changelogPhase} for ${candidate}`);
    }
  } else if (changelogPhase !== "POST") {
    c.finding("phase", "provenance claims publishedToRegistry=true but CHANGELOG does not record publication");
  } else if (
    /Pre-Publication Checklist/.test(checklist) ||
    /DO NOT PUBLISH/.test(packetReadme) ||
    /owner publication pending/.test(packetReadme) ||
    /Publication remains strictly gated/.test(packet)
  ) {
    c.finding("phase", "provenance claims POST but packet still carries pre-publication labels");
  } else {
    c.ok("phase", "provenance, packet, and CHANGELOG all POST");
  }

  if (isDraftEvidence && changelogStatus !== "draft") {
    c.finding("changelog", "draft/inconclusive evidence is only valid under the exact draft candidate status");
  }
  if (!isDraftEvidence && evidence !== undefined && evidence.format !== "lugas-release-evidence-v2") {
    c.finding("changelog", `release evidence format ${String(evidence.format)} is not lugas-release-evidence-v2`);
  }
  // Executed counters, wherever recorded, are counts: negative or
  // fractional values are malformed evidence in any phase (the draft
  // branch above reports its own specific diagnostic).
  if (
    !isDraftEvidence &&
    evidence?.format === "lugas-release-evidence-v2" &&
    changelogStatus !== "draft" &&
    (evidence.blockingFailures !== undefined || evidence.alerts !== undefined) &&
    (!isNonNegativeSafeInteger(evidence.blockingFailures) || !isNonNegativeSafeInteger(evidence.alerts))
  ) {
    c.finding("changelog", `executed evidence counters must be non-negative safe integers: blockingFailures=${String(evidence.blockingFailures)} alerts=${String(evidence.alerts)}`);
  }

  // 7. Evidence docs: present, and no unverified registry claim for a
  // successor candidate (SKIP/INCONCLUSIVE must not read as PASS).
  for (const path of REQUIRED_FILES.filter((p) => p.startsWith("docs/reports/issues/"))) {
    const doc = text(files, path);
    if (doc !== undefined && doc.trim().length > 0) c.ok("evidence-doc", `${path} present`);
    else if (doc !== undefined) c.finding("evidence-doc", `${path} is empty`);
  }
  const s2 = text(files, "docs/reports/issues/451-ca22-installed-artifact.md") ?? "";
  const s2Paragraphs = s2.split(/\n\s*\n/).filter((l) => /beta\.9/.test(l));
  if (s2Paragraphs.length === 0) {
    c.finding("evidence-doc", "S2 doc no longer states the beta.9 registry boundary");
  } else {
    let boundaryOk = true;
    for (const paragraph of s2Paragraphs) {
      const boundary = /owner-gated|not (?:yet )?verified/i.test(paragraph);
      const withoutNegation = paragraph.replace(/not (?:yet )?verified/gi, "");
      const claim = /\b(?:pass|passed|verified|green|completed successfully)\b/i.test(withoutNegation);
      if (claim || !boundary) boundaryOk = false;
    }
    if (!boundaryOk) {
      c.finding("evidence-doc", "every S2 beta.9 paragraph must carry an owner-gated boundary and no registry-pass claim");
    } else {
      c.ok("evidence-doc", "S2 beta.9 registry verification explicitly owner-gated, not claimed");
    }
  }

  return c.result();
}

function loadRepo(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const path of REQUIRED_FILES) {
    try {
      files.set(path, readFileSync(join(root, path)));
    } catch (error) {
      // Only absence is a checker finding; other I/O failures are exit 2.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(abs);
      if (stat.isDirectory()) walk(abs, rel);
      else if (stat.isFile()) files.set(`${PACKET_DIR}/${rel}`, readFileSync(abs));
      else throw new Error(`unsupported packet entry: ${rel}`);
    }
  };
  try {
    walk(join(root, PACKET_DIR), "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return files;
}

function gitTreeProbe(root: string): (commit: string, recordedTree: string) => TreeProbe {
  return (commit, recordedTree) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.toUpperCase().startsWith("GIT_")) env[key] = value;
    }
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    const run = (args: string[], input?: string) =>
      Bun.spawnSync(["git", "-C", root, ...args], {
        env,
        timeout: 30_000,
        stdin: input === undefined ? "ignore" : Buffer.from(input),
        stdout: "pipe",
        stderr: "pipe",
      });
    try {
      const gitDir = run(["rev-parse", "--git-dir"]);
      if (!gitDir.success) return { status: "error", reason: "not a git repository" };
      const shallow = run(["rev-parse", "--is-shallow-repository"]);
      if (!shallow.success) return { status: "error", reason: "git shallow probe failed" };
      const batch = run(["cat-file", "--batch-check"], `${commit}\n`);
      if (!batch.success) return { status: "error", reason: "git cat-file failed" };
      const batchLine = batch.stdout.toString().trim();
      if (batchLine === `${commit} missing`) {
        return shallow.stdout.toString().trim() === "true"
          ? { status: "absent" }
          : { status: "missing-full" };
      }
      if (!batchLine.startsWith(`${commit} commit `)) {
        return { status: "error", reason: "source object is not a commit" };
      }
      const tree = run(["rev-parse", `${commit}^{tree}`]);
      if (!tree.success) return { status: "error", reason: "git rev-parse tree failed" };
      const actualTree = tree.stdout.toString().trim();
      return actualTree === recordedTree ? { status: "match" } : { status: "mismatch", actualTree };
    } catch {
      return { status: "error", reason: "git could not start" };
    }
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let root = resolve(import.meta.dir, "..", "..");
  let valid = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1] !== undefined) root = resolve(args[++i]!);
    else valid = false;
  }
  if (!valid) {
    process.stdout.write("ERROR input: expected [--root <path>]\nSUMMARY ERROR pass=0 findings=0 inconclusive=0 errors=1\n");
    process.exitCode = 2;
  } else {
    try {
      const result = checkEvidence(loadRepo(root), gitTreeProbe(root));
      process.stdout.write(result.output);
      process.exitCode = result.exitCode;
    } catch {
      process.stdout.write("ERROR io: could not read repository evidence\nSUMMARY ERROR pass=0 findings=0 inconclusive=0 errors=1\n");
      process.exitCode = 2;
    }
  }
}
