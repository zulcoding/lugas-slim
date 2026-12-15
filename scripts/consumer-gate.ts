/**
 * Consumer subprocess test gate (CA-26).
 *
 * These suites spawn npm pack / tsc / node subprocesses against packed
 * tarballs. Under CPU contention they exceed Bun's default 5000ms per-test
 * timeout and fail as false negatives (11 timeouts in the 2026-12-13 verify
 * run), hiding real regressions behind load noise.
 *
 * They are therefore split out of the fast inner-loop `bun test` run and
 * executed by the dedicated `verify:consumers` gate with an explicit
 * per-test timeout. `bun run verify` runs BOTH gates fail-closed, and CI
 * runs `bun run verify`, so no consumer test is skipped or dropped — the
 * split only changes which invocation owns them and their timeout budget.
 *
 * This module is the single source of truth for the file list; verify.ts,
 * scripts/run-tests.ts, and scripts/verify-consumers.ts all derive their
 * commands from it (pinned by tests/unit/verify-consumer-gate.test.ts).
 */

/** Test files owned by the consumer gate, repo-relative. */
export const CONSUMER_TEST_FILES = [
  // M7-005 checkJs type-independence (2 subprocess tests)
  "tests/browser/type-independence.test.ts",
  // client export surface incl. npm pack dry run (5 tests)
  "tests/package/client-export/client-export.test.ts",
  // README tarball consumer compile fixtures (2 subprocess tests)
  "tests/package/consumer-types/consumer-types.test.ts",
  // M6R1-006 beta package consumers (7 subprocess tests)
  "tests/release/package-consumers/consumers.test.ts",
] as const;

/** Per-test timeout for subprocess-heavy consumer suites. */
export const CONSUMER_TIMEOUT_MS = 60_000;

/**
 * Fast inner-loop test command: every test file EXCEPT the consumer suites.
 * Extra argv (e.g. a path filter) is forwarded after the ignore patterns.
 */
export function mainTestCommand(extraArgv: readonly string[] = []): string[] {
  return [
    "bun",
    "test",
    // Anchor to the full repo-relative path: a basename-only glob would
    // silently drop any other suite sharing a generic basename (e.g. a
    // second consumers.test.ts) from the main run without adding it here.
    ...CONSUMER_TEST_FILES.flatMap((file) => ["--path-ignore-patterns", `**/${file}`]),
    ...extraArgv,
  ];
}

/** Consumer gate command: only the consumer suites, generous timeout. */
export function consumerTestCommand(): string[] {
  return ["bun", "test", ...CONSUMER_TEST_FILES, "--timeout", String(CONSUMER_TIMEOUT_MS)];
}
