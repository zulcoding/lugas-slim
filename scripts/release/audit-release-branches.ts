import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface AuditTarget {
  label: string;
  location: string;
}

export interface AuditResult {
  exitCode: 0 | 1 | 2;
  output: string;
}

const DEFAULT_TARGETS: readonly AuditTarget[] = [
  { label: "ther12k", location: "https://github.com/ther12k/lugas.git" },
  { label: "zulcoding", location: "https://github.com/zulcoding/lugas.git" },
];

const REMOTE_MAIN = "refs/heads/main";
const REMOTE_RELEASE = "refs/heads/release/";
const AUDIT_MAIN = "refs/audit/main";
const AUDIT_RELEASE = "refs/audit/release/";
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface AdvertisedRef {
  source: string;
  destination: string;
  oid: string;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function gitEnvironment(): Record<string, string> {
  // Do not inherit a caller's repository, object store, config overrides,
  // namespace, replacement objects, or Git transport overrides.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.toUpperCase().startsWith("GIT_")) {
      env[key] = value;
    }
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http:https:git:ssh",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no",
  };
}

function runGit(
  directory: string,
  env: Record<string, string>,
  stage: string,
  args: string[],
): string {
  let result;
  try {
    result = Bun.spawnSync(["git", "-C", directory, ...args], {
      env,
      timeout: 120_000,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    throw new Error(`git ${stage} could not start`);
  }
  if (!result.success) {
    // Raw Git stderr can contain credentials, random snapshot paths, or
    // terminal control characters from a remote. Report the failed stage.
    throw new Error(`git ${stage} failed (exit ${result.exitCode ?? "unknown"})`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
  } catch {
    throw new Error(`git ${stage} returned invalid UTF-8`);
  }
}

function lines(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\n")) throw new Error("incomplete Git output");
  return output.slice(0, -1).split("\n");
}

function normalizeTargets(targets: readonly AuditTarget[]): AuditTarget[] {
  if (targets.length === 0) throw new Error("no audit targets");
  const seen = new Set<string>();
  return targets.map((target) => {
    if (
      !target ||
      typeof target.label !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(target.label)
    ) {
      throw new Error("invalid repository label");
    }
    const { label, location } = target;
    if (seen.has(label)) throw new Error(`duplicate repository label: ${label}`);
    seen.add(label);
    if (
      typeof location !== "string" ||
      location.trim() === "" ||
      /[\x00-\x1f\x7f]/.test(location)
    ) {
      throw new Error(`invalid repository location: ${label}`);
    }
    if (/^(?:https?|git|ssh|file):\/\//.test(location)) return { label, location };
    if (/^[A-Za-z][A-Za-z0-9+.-]*(?::\/\/|::)/.test(location)) {
      throw new Error(`unsupported repository transport: ${label}`);
    }
    // Resolve paths before Git changes into a snapshot. An absolute path
    // also cannot be mistaken for a configured remote name or option.
    return { label, location: resolve(location) };
  }).sort((a, b) => compare(a.label, b.label));
}

function auditSnapshot(
  root: string,
  target: AuditTarget,
  env: Record<string, string>,
): { output: string[]; findings: number } {
  const git = (stage: string, ...args: string[]) => runGit(root, env, stage, args);
  git("init", "init", "--bare", "--template=", "--object-format=sha1", ".");
  const listing = git(
    "ls-remote",
    "ls-remote", "--heads", "--refs", "--", target.location, REMOTE_MAIN, `${REMOTE_RELEASE}*`,
  );

  const advertised = new Map<string, AdvertisedRef>();
  for (const line of lines(listing)) {
    const [oid, source, ...extra] = line.split("\t");
    if (!oid || !source || extra.length > 0 || !FULL_OID.test(oid)) {
      throw new Error("invalid remote ref advertisement");
    }
    // ls-remote patterns can also match refname tails. Use full names here.
    if (source !== REMOTE_MAIN && !source.startsWith(REMOTE_RELEASE)) continue;
    git("check-ref-format", "check-ref-format", source);
    const destination = source === REMOTE_MAIN
      ? AUDIT_MAIN
      : AUDIT_RELEASE + source.slice(REMOTE_RELEASE.length);
    if (advertised.has(destination)) throw new Error("duplicate advertised ref");
    advertised.set(destination, { source, destination, oid });
  }

  const main = advertised.get(AUDIT_MAIN);
  if (!main) throw new Error("main ref is missing");
  // A server can hide refs (uploadpack.hideRefs) without failing ls-remote.
  // For local targets, cross-check the advertisement against direct ref
  // enumeration; for remotes the audit scope is refs visible to transport.
  const localPath = target.location.startsWith("file://")
    ? fileURLToPath(target.location)
    : /^(?:https?|git|ssh):\/\//.test(target.location) ? null : target.location;
  if (localPath !== null) {
    const direct = new Map<string, string>();
    for (const line of lines(runGit(localPath, env, "direct ref enumeration",
      ["for-each-ref", "--format=%(refname)%09%(objectname)",
        REMOTE_MAIN, REMOTE_RELEASE]))) {
      const [name, oid, ...extra] = line.split("\t");
      if (!name || !oid || extra.length > 0) throw new Error("invalid direct ref enumeration");
      direct.set(name, oid);
    }
    const advertisedBySource = new Map(
      [...advertised.values()].map((ref) => [ref.source, ref.oid]));
    if (direct.size !== advertisedBySource.size ||
        [...direct].some(([name, oid]) => advertisedBySource.get(name) !== oid)) {
      throw new Error("advertised refs do not match direct enumeration (hidden refs?)");
    }
  }
  const expected = [...advertised.values()].sort((a, b) => compare(a.source, b.source));
  if (expected.some((ref) => ref.oid.length !== main.oid.length)) {
    throw new Error("inconsistent advertised object IDs");
  }

  let directory = root;
  if (main.oid.length === 64) {
    git("init SHA-256", "init", "--bare", "--template=", "--object-format=sha256", "sha256");
    directory = join(root, "sha256");
  }
  const snapshot = (stage: string, ...args: string[]) => runGit(directory, env, stage, args);
  // Use only the exact refs advertised above. In particular, an empty
  // release namespace requires no release refspec at all.
  snapshot(
    "fetch",
    "fetch", "--no-tags", "--prune", "--atomic", "--no-recurse-submodules",
    "--no-auto-maintenance", "--", target.location,
    ...expected.map(({ source, destination }) => `+${source}:${destination}`),
  );
  if (snapshot("shallow check", "rev-parse", "--is-shallow-repository") !== "false\n") {
    throw new Error("snapshot ancestry is shallow or cannot be established");
  }

  const fetched = new Set<string>();
  for (const line of lines(snapshot(
    "ref enumeration",
    "for-each-ref", "--format=%(refname)%09%(objectname)%09%(objecttype)", "refs/audit/",
  ))) {
    const [name, oid, kind, ...extra] = line.split("\t");
    if (
      !name || extra.length > 0 || kind !== "commit" ||
      fetched.has(name) || advertised.get(name)?.oid !== oid
    ) {
      throw new Error("fetched refs do not match the advertised commit tips");
    }
    fetched.add(name);
  }
  if (fetched.size !== advertised.size) {
    throw new Error("one or more advertised refs were not fetched");
  }
  snapshot("connectivity check", "fsck", "--connectivity-only", "--no-dangling", "--no-reflogs");

  const output: string[] = [];
  let findings = 0;
  for (const ref of expected) {
    if (ref.destination === AUDIT_MAIN) continue;
    const commits = lines(snapshot(
      "rev-list", "rev-list", `${main.oid}..${ref.oid}`, "--",
    ));
    if (
      commits.some((oid) => !FULL_OID.test(oid) || oid.length !== main.oid.length) ||
      new Set(commits).size !== commits.length
    ) {
      throw new Error("invalid rev-list output");
    }
    commits.sort(compare);
    const branch = JSON.stringify(ref.source.slice("refs/heads/".length));
    const detail = `repo=${target.label} branch=${branch} main=${main.oid} tip=${ref.oid} unique=${commits.length}`;
    if (commits.length === 0) {
      output.push(`PASS ${detail}`);
    } else {
      findings++;
      output.push(`FINDING ${detail} uniqueCommits=${commits.join(",")}`);
    }
  }
  if (output.length === 0) {
    output.push(`PASS repo=${target.label} main=${main.oid} releaseBranches=0`);
  }
  return { output, findings };
}

function auditTarget(target: AuditTarget, env: Record<string, string>) {
  let root: string;
  try {
    root = mkdtempSync(join(tmpdir(), "lugas-release-audit-"));
  } catch {
    throw new Error("could not create temporary snapshot");
  }
  try {
    return auditSnapshot(root, target, env);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      throw new Error("could not remove temporary snapshot");
    }
  }
}

function inputError(error: unknown): AuditResult {
  const reason = error instanceof Error ? error.message : "invalid input";
  return {
    exitCode: 2,
    output: `ERROR input: ${reason}\nSUMMARY ERROR targets=0 checked=0 findings=0 errors=1\n`,
  };
}

export function auditRepositories(targets: readonly AuditTarget[]): AuditResult {
  let ordered: AuditTarget[];
  try {
    ordered = normalizeTargets(targets);
  } catch (error) {
    return inputError(error);
  }

  const output: string[] = [];
  const env = gitEnvironment();
  let checked = 0;
  let findings = 0;
  let errors = 0;
  for (const target of ordered) {
    try {
      // Do not emit partial branch results for a failed target.
      const result = auditTarget(target, env);
      for (const line of result.output) output.push(line);
      findings += result.findings;
      checked++;
    } catch (error) {
      errors++;
      const reason = error instanceof Error ? error.message : "unknown audit failure";
      output.push(`ERROR repo=${target.label} reason=${reason}`);
    }
  }
  const exitCode = errors > 0 ? 2 : findings > 0 ? 1 : 0;
  const status = exitCode === 2 ? "ERROR" : exitCode === 1 ? "FINDINGS" : "PASS";
  output.push(
    `SUMMARY ${status} targets=${ordered.length} checked=${checked} findings=${findings} errors=${errors}`,
  );
  return { exitCode, output: `${output.join("\n")}\n` };
}

function parseArgs(args: string[]): readonly AuditTarget[] {
  if (args.length === 0) return DEFAULT_TARGETS;
  const targets: AuditTarget[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    const separator = value?.indexOf("=") ?? -1;
    if (args[i] !== "--repo" || value === undefined || separator <= 0) {
      throw new Error("expected --repo <label>=<url-or-path> (repeatable)");
    }
    targets.push({
      label: value.slice(0, separator),
      location: value.slice(separator + 1),
    });
  }
  return targets;
}

if (import.meta.main) {
  let result: AuditResult;
  try {
    result = auditRepositories(parseArgs(process.argv.slice(2)));
  } catch (error) {
    result = inputError(error);
  }
  process.stdout.write(result.output);
  process.exitCode = result.exitCode;
}
