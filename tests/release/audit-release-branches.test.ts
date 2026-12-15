import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";

// Each audit spawns several Git subprocesses against fresh snapshots;
// on a loaded host one audit can take seconds (consumer-gate lesson CA-26).
setDefaultTimeout(60_000);
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { auditRepositories } from "../../scripts/release/audit-release-branches";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lugas-release-audit-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gitEnv(): Record<string, string> {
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
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

function git(location: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", location, ...args], {
    env: gitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) {
    throw new Error(`fixture git ${args[0]} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trimEnd();
}

function commit(location: string, message: string, content = message): string {
  writeFileSync(join(location, "fixture.txt"), `${content}\n`);
  git(location, "add", "--", "fixture.txt");
  git(location, "commit", "-m", message);
  return git(location, "rev-parse", "HEAD");
}

function fixture(name = "source"): string {
  const location = join(root, name);
  mkdirSync(location);
  git(location, "init", "--template=", "--object-format=sha1", "-b", "main", ".");
  git(location, "config", "user.name", "Audit Fixture");
  git(location, "config", "user.email", "audit@example.invalid");
  commit(location, "base");
  return location;
}

function release(location: string, name = "v1"): void {
  git(location, "checkout", "-b", `release/${name}`, "main");
}

function audit(location: string) {
  return auditRepositories([{ label: "fixture", location }]);
}

// Observe real Git calls, optionally replacing exactly one command kind
// with a failing Git invocation. The production CLI has no fault-injection flag.
function watchGit(failCommand?: string) {
  const original = Bun.spawnSync;
  const snapshots: string[] = [];
  let failures = 0;
  const spy = spyOn(Bun, "spawnSync").mockImplementation((...args: unknown[]) => {
    const argv: unknown = args[0];
    if (Array.isArray(argv) && argv[0] === "git" && argv[1] === "-C") {
      if (
        argv[3] === "init" && argv.includes("--bare") &&
        typeof argv[2] === "string"
      ) {
        snapshots.push(argv[2]);
      }
      if (argv[3] === failCommand) {
        failures++;
        return Reflect.apply(original, Bun, [
          ["git", "--intentionally-invalid-audit-test-option"],
          args[1],
        ]);
      }
    }
    return Reflect.apply(original, Bun, args);
  });
  return { spy, snapshots, failureCount: () => failures };
}

test("T01: valid main with no release refs passes", () => {
  const location = fixture();
  const main = git(location, "rev-parse", "main");
  const result = audit(location);
  expect(result.exitCode).toBe(0);
  expect(result.output).toBe(
    `PASS repo=fixture main=${main} releaseBranches=0\n` +
    "SUMMARY PASS targets=1 checked=1 findings=0 errors=0\n",
  );
});

test("T02: a fully merged release branch passes", () => {
  const location = fixture();
  release(location);
  const tip = commit(location, "release fix");
  git(location, "checkout", "main");
  git(location, "merge", "--no-ff", "-m", "merge release", "release/v1");
  const result = audit(location);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain('PASS repo=fixture branch="release/v1"');
  expect(result.output).toContain(`tip=${tip} unique=0`);
});

test("T03: a release branch behind main passes", () => {
  const location = fixture();
  git(location, "branch", "release/behind");
  commit(location, "main advances");
  const result = audit(location);
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain('PASS repo=fixture branch="release/behind"');
  expect(result.output).toContain("unique=0");
});

test("T04: a single unique commit is reported with full SHAs", () => {
  const location = fixture();
  const main = git(location, "rev-parse", "main");
  release(location);
  const tip = commit(location, "release only");
  const result = audit(location);
  expect(result.exitCode).toBe(1);
  expect(result.output).toBe(
    `FINDING repo=fixture branch="release/v1" main=${main} tip=${tip} unique=1 uniqueCommits=${tip}\n` +
    "SUMMARY FINDINGS targets=1 checked=1 findings=1 errors=0\n",
  );
});

test("T05: two unique commits are both reported", () => {
  const location = fixture();
  release(location);
  const first = commit(location, "release one");
  const second = commit(location, "release two");
  const result = audit(location);
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(`tip=${second} unique=2 uniqueCommits=${[first, second].sort().join(",")}`);
});

test("T06: clean and divergent branches are reported in branch order", () => {
  const location = fixture();
  release(location, "z-diverged");
  commit(location, "release only");
  git(location, "branch", "release/a/merged", "main");
  const result = audit(location);
  expect(result.exitCode).toBe(1);
  const [clean, finding] = result.output.split("\n");
  expect(clean).toContain('PASS repo=fixture branch="release/a/merged"');
  expect(finding).toContain('FINDING repo=fixture branch="release/z-diverged"');
});

test("T07: an adapted fix with the same tree does not make the original commit reachable", () => {
  const location = fixture();
  release(location);
  const original = commit(location, "original release fix", "fixed content");
  git(location, "checkout", "main");
  const adapted = commit(location, "adapt fix on main", "fixed content");
  expect(adapted).not.toBe(original);
  expect(git(location, "rev-parse", "main^{tree}")).toBe(
    git(location, "rev-parse", "release/v1^{tree}"),
  );
  const result = audit(location);
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(`main=${adapted} tip=${original} unique=1 uniqueCommits=${original}`);
});

test("T08: a stale tracking ref in the caller is ignored after source deletion", () => {
  const source = fixture();
  release(source);
  const stale = commit(source, "old release");
  git(source, "checkout", "main");
  const caller = join(root, "caller");
  git(root, "clone", "--template=", "--", source, caller);
  git(source, "branch", "-D", "release/v1");
  const ref = "refs/remotes/origin/release/v1";
  expect(git(caller, "rev-parse", ref)).toBe(stale);

  const previous = process.cwd();
  try {
    process.chdir(caller);
    const result = audit(relative(caller, source));
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("releaseBranches=0");
    expect(result.output).not.toContain("release/v1");
  } finally {
    process.chdir(previous);
  }
  expect(git(caller, "rev-parse", ref)).toBe(stale);
});

test("T09a: an unavailable remote is an error, not a clean audit", () => {
  const result = audit(join(root, "not-a-repository"));
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("ERROR repo=fixture reason=git ls-remote failed");
  expect(result.output).not.toContain("SUMMARY PASS");
});

test("T09b: fetch failure after a successful advertisement is an error", () => {
  const location = fixture();
  const watcher = watchGit("fetch");
  try {
    const result = audit(location);
    expect(watcher.failureCount()).toBe(1);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("ERROR repo=fixture reason=git fetch failed");
    expect(result.output).not.toContain("SUMMARY PASS");
  } finally {
    watcher.spy.mockRestore();
  }
});

test("T10: missing main is an error even when a release exists", () => {
  const location = fixture();
  release(location);
  git(location, "branch", "-D", "main");
  const result = audit(location);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("ERROR repo=fixture reason=main ref is missing");
  expect(result.output).not.toContain("SUMMARY PASS");
});

for (const [command, stage] of [
  ["for-each-ref", "direct ref enumeration"],
  ["rev-list", "rev-list"],
] as const) {
  test(`T11: Git ${stage} failure fails closed`, () => {
    const location = fixture();
    release(location);
    commit(location, "release only");
    const watcher = watchGit(command);
    try {
      const result = audit(location);
      expect(watcher.failureCount()).toBe(1);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain(`ERROR repo=fixture reason=git ${stage} failed`);
      expect(result.output).not.toContain("PASS ");
      expect(result.output).not.toContain("FINDING ");
    } finally {
      watcher.spy.mockRestore();
    }
  });
}

test("T12: a shallow source cannot prove ancestry, even with no release branches", () => {
  const source = fixture();
  commit(source, "main tip");
  const shallow = join(root, "shallow");
  git(root, "clone", "--template=", "--no-local", "--depth=1", "--branch", "main", "--", source, shallow);
  expect(git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");
  expect(git(shallow, "rev-list", "--count", "main")).toBe("1");
  expect(git(source, "rev-list", "--count", "main")).toBe("2");

  const result = audit(shallow);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("ERROR repo=fixture");
  expect(result.output).not.toContain("PASS ");
});

test("T13: a finding in the first target cannot hide an error in the second", () => {
  const location = fixture();
  release(location);
  commit(location, "release only");
  const result = auditRepositories([
    { label: "a-finding", location },
    { label: "b-error", location: join(root, "missing") },
  ]);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("FINDING repo=a-finding");
  expect(result.output).toContain("ERROR repo=b-error");
  expect(result.output).toContain("SUMMARY ERROR targets=2 checked=1 findings=1 errors=1");
  expect(result.output).not.toContain("SUMMARY PASS");
});

test("T14: auditing the caller's repository changes neither checkout nor Git state", () => {
  const location = fixture();
  git(location, "tag", "fixture-tag");
  release(location);
  commit(location, "release only");
  const state = () => ({
    head: readFileSync(join(location, ".git", "HEAD")),
    headOid: git(location, "rev-parse", "HEAD"),
    index: readFileSync(join(location, ".git", "index")),
    refs: git(location, "for-each-ref", "--format=%(refname) %(objectname)"),
    status: git(location, "status", "--porcelain=v1", "--untracked-files=all"),
    file: readFileSync(join(location, "fixture.txt")),
  });
  const before = state();
  expect(before.status).toBe("");
  const previous = process.cwd();
  try {
    process.chdir(location);
    expect(audit(".").exitCode).toBe(1);
  } finally {
    process.chdir(previous);
  }
  expect(state()).toEqual(before);
});

test("T15: snapshots are removed after both failure and success", () => {
  const location = fixture();
  release(location);
  commit(location, "release only");
  for (const failCommand of ["rev-list", undefined]) {
    const watcher = watchGit(failCommand);
    try {
      expect(audit(location).exitCode).toBe(failCommand ? 2 : 1);
      expect(watcher.snapshots).toHaveLength(1);
      for (const snapshot of watcher.snapshots) expect(existsSync(snapshot)).toBe(false);
    } finally {
      watcher.spy.mockRestore();
    }
  }
});

test("T16: two audits of the same snapshots produce identical output in label order", () => {
  const left = fixture("left");
  const right = fixture("right");
  release(left);
  commit(left, "release only");
  const a = { label: "a", location: left };
  const z = { label: "z", location: right };
  const first = auditRepositories([z, a]);
  const second = auditRepositories([a, z]);
  expect(first.exitCode).toBe(1);
  expect(second).toEqual(first);
  expect(first.output.split("\n")[0]).toContain("FINDING repo=a ");
  expect(first.output.split("\n")[1]).toContain("PASS repo=z ");
  expect(first.output).toContain("SUMMARY FINDINGS targets=2 checked=2 findings=1 errors=0");
});

test("invalid targets cannot yield a passing audit", () => {
  const location = fixture();
  expect(auditRepositories([]).exitCode).toBe(2);
  const duplicate = auditRepositories([
    { label: "fixture", location },
    { label: "fixture", location },
  ]);
  expect(duplicate.exitCode).toBe(2);
  expect(duplicate.output).toContain("duplicate repository label");
  expect(auditRepositories([{ label: "bad label", location }]).exitCode).toBe(2);
  expect(auditRepositories([{ label: "fixture", location: "" }]).exitCode).toBe(2);
});

test("T17: a hidden release ref on a local target cannot yield PASS", () => {
  const location = fixture();
  release(location);
  commit(location, "unmerged release fix");
  git(location, "config", "uploadpack.hideRefs", "refs/heads/release");
  const result = audit(location);
  expect(result.exitCode).not.toBe(0);
  expect(result.output).not.toContain("releaseBranches=0");
  expect(result.output).not.toContain("SUMMARY PASS");
});

test("T18: file:// hidden release ref cannot yield PASS", () => {
  const location = fixture();
  release(location);
  commit(location, "unmerged release fix");
  git(location, "config", "uploadpack.hideRefs", "refs/heads/release");
  const result = auditRepositories([{ label: "fixture", location: `file://${location}` }]);
  expect(result.exitCode).not.toBe(0);
  expect(result.output).not.toContain("SUMMARY PASS");
});
