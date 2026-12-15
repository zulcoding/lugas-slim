/**
 * Verify-wrapper status mapping for the #451 S3 evidence checker.
 *
 * The checker may finish INCONCLUSIVE (exit 0) in a shallow clone where the
 * recorded source object is absent. That must never render as PASS
 * (Astra S3: SKIP/INCONCLUSIVE tidak jadi PASS; Dot gate PR #5): in
 * development/CI verify it is a visible non-blocking INCONCLUSIVE, and in
 * release-mode verify an unverified tree fails the gate.
 */
export type EvidenceGateStatus = "PASS" | "FAIL" | "INCONCLUSIVE";

export function resolveEvidenceStatus(options: {
  readonly exitCode: number;
  readonly output: string;
  readonly release: boolean;
}): EvidenceGateStatus {
  if (options.exitCode !== 0) return "FAIL";
  const summary = options.output.match(/^SUMMARY (\w+)/m)?.[1];
  if (summary === "PASS") return "PASS";
  if (summary === "INCONCLUSIVE") return options.release ? "FAIL" : "INCONCLUSIVE";
  // Exit 0 without a recognized summary is not evidence of anything.
  return "FAIL";
}
