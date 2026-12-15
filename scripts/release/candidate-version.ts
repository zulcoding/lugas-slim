/**
 * Single source of truth for the release candidate identity.
 *
 * Three release scripts must agree on one version for a candidate to be
 * coherent: the tarball packager (package-beta.ts), the packet builder
 * (build-beta-packet.ts, which selects and attests the tarball), and the
 * release-mode performance gate (check-performance-budget.ts, which hashes
 * the tarball into release-evidence.json). They previously carried three
 * independent literals — bumping one produced a beta.N tarball with beta.N-1
 * evidence hashes (candidate-prep review, 2026-09-12).
 *
 * Changing this constant IS a candidate-input change: commit it (clean tree)
 * before running the rehearsal, per the release checklist.
 *
 * beta.7 (2026-11-28): successor candidate selected by owner decision on the
 * qualification gate (#442). Delta vs the attested beta.6 bytes (8de2da4):
 * the #445 app-config diagnostic fix (src/core/app.ts, src/internal/
 * diagnostics.ts) plus tests/docs/evidence hardening (#449/#450 errata,
 * #468/#472/#473). Platform disposition for assets.dirs: documented kernel
 * floor Linux ≥ 5.6, no source change (ADR-0018, 2026-11-28 note).
 *
 * beta.8 (2026-12-03): successor to an UNPUBLISHED beta.7. beta.7 was
 * attested but not published or tagged; its shipped README.md still claimed
 * macOS arm64 support, and #482 retired that claim (the macOS CI cells were
 * cancelling with zero steps, replaced by ubuntu-24.04-arm). The README is
 * rendered as the npm package page and cannot be patched after publication,
 * so the candidate is re-cut instead of publishing a claim no matrix backs.
 * src/ is byte-identical to the beta.7 source (3d902b3) — this candidate
 * differs only in docs, evidence, and the release tooling itself.
 *
 * beta.9 (2026-12-14): candidate preparation only; not published or
 * attested. Successor carrying the CA-22 serve/lifecycle/route-guard fixes
 * and CA-26 verify-gate fixes merged upstream (#490/#491), plus fork S1
 * release-branch audit guard, S2 installed-artifact regression, S3 evidence
 * consistency. Benchmark comparison inconclusive due to drift; no perf claim.
 */
export const CANDIDATE_VERSION = "0.1.0-beta.9";
