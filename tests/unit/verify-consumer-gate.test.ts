/**
 * Consumer-gate pins (CA-26): the subprocess-heavy consumer suites must stay
 * split out of the fast test run with an explicit timeout, must stay wired
 * fail-closed into `bun run verify` (and therefore CI), and the verify
 * typecheck must not assume a `bunx` binary exists.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CONSUMER_TEST_FILES,
  CONSUMER_TIMEOUT_MS,
  consumerTestCommand,
  mainTestCommand,
} from "../../scripts/consumer-gate";

const ROOT = resolve(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("consumer gate definition (CA-26)", () => {
  test("every listed consumer suite exists on disk", () => {
    for (const file of CONSUMER_TEST_FILES) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
    expect(CONSUMER_TEST_FILES.length).toBeGreaterThan(0);
  });

  test("consumer timeout is explicit and at least 30s", () => {
    expect(CONSUMER_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(consumerTestCommand()).toContain("--timeout");
    expect(consumerTestCommand()).toContain(String(CONSUMER_TIMEOUT_MS));
  });

  test("consumer command runs exactly the listed suites", () => {
    const command = consumerTestCommand();
    for (const file of CONSUMER_TEST_FILES) expect(command).toContain(file);
  });

  test("main test command excludes every consumer suite by full repo-relative path", () => {
    const command = mainTestCommand();
    const patterns = command.flatMap((arg, i) =>
      arg === "--path-ignore-patterns" ? [command[i + 1]] : [],
    );
    // Full-path anchor, never basename-only: a generic basename glob
    // (e.g. **/consumers.test.ts) would silently drop a same-named
    // suite in another directory from every gate.
    expect(patterns).toEqual(CONSUMER_TEST_FILES.map((file) => `**/${file}`));
  });
});

describe("verify wiring (CA-26)", () => {
  test("verify.ts runs both gates and typechecks via bun x, never bunx", () => {
    const verify = read("scripts/verify.ts");
    expect(verify).toContain("mainTestCommand()");
    expect(verify).toContain('"bun", "x", "tsc"');
    expect(verify).not.toContain('"bunx"');
    expect(verify).not.toContain("bunx tsc");
  });

  test("verify.ts routes consumers through verify:consumers so missing suites fail closed", () => {
    const verify = read("scripts/verify.ts");
    // Raw consumerTestCommand() here would bypass the existsSync guard in
    // verify-consumers.ts; bun test ORs positional filters, so a missing
    // suite would still exit 0 on the remaining files.
    expect(verify).toContain('["consumers", ["bun", "run", "verify:consumers"]]');
    expect(verify).not.toContain("consumerTestCommand()");
  });

  test("verify-consumers.ts fails closed on a missing consumer suite", () => {
    const gate = read("scripts/verify-consumers.ts");
    expect(gate).toContain("existsSync");
    expect(gate).toContain("CONSUMER_TEST_FILES.filter");
    expect(gate).toContain("process.exit(1)");
  });

  test("no package.json script assumes a bunx binary", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const script of Object.values(pkg.scripts)) {
      expect(script).not.toContain("bunx");
    }
  });

  test("benchmark type-cost check does not assume bunx", () => {
    expect(read("scripts/benchmark-client-types.ts")).not.toContain("bunx");
  });

  test("package.json exposes verify:consumers and routes test through the split", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["verify:consumers"]).toBe("bun run scripts/verify-consumers.ts");
    expect(pkg.scripts["test"]).toBe("bun run scripts/run-tests.ts");
    expect(pkg.scripts["verify"]).toBe("bun run scripts/verify.ts");
  });

  test("verify.ts help interpolates the consumer timeout; run-tests spawns at repo root", () => {
    const verify = read("scripts/verify.ts");
    expect(verify).toContain("--timeout ${CONSUMER_TIMEOUT_MS}");
    expect(verify).not.toContain("--timeout 60000");
    expect(read("scripts/run-tests.ts")).toContain("cwd: root");
  });

  test("CI runs the full verify gate, so the consumer gate is fail-closed there", () => {
    expect(read(".github/workflows/ci.yml")).toContain("bun run verify");
  });
});
