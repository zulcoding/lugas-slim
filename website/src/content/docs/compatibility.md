---
title: "Compatibility"
description: "Supported Bun, TypeScript, validator, and platform combinations."
---
This table is generated from CI results (`compatibility.yml`) run against
`main` and every release candidate — the six-cell matrix was green on
`1e96d14`, the source commit of the published `0.1.0-beta.8`, on 2026-12-03,
after the macOS→arm64-Linux swap. It describes `0.1.0-beta.8`, `main` and
future candidates; the superseded beta.7 packet is immutable and keeps its own
historical statement (at which point the retired Apple column was still
green). Unsupported combinations are
explicit; support is not implied by broad semver ranges.

## Runtime (server core + CLI + testing helpers)

The CLI is verified per-platform in the same matrix (`tests/cli/` covers process spawning, signals, and timeouts — the areas where OSes differ).

Resolved patch values below are lock/CI-resolved; the "1.4.x latest patch" selector resolves at matrix run time and the exact version is archived per cell in CI ([matrix evidence](https://github.com/ther12k/lugas/blob/main/docs/reports/m6-compatibility.md)).

| Server core / CLI | Declared selector | Exact tested | Linux x86-64 | Linux arm64 | Windows x64 |
|---|---|---|---|---|---|
| Server core | **1.4.0** | 1.4.0 | ✅ | ✅ | ✅ |
| Server core | **1.4.x** latest patch near release | recorded in CI summary per run | ✅ | ✅ | ✅ |

macOS is **not** part of the matrix and is not claimed as supported. It was
replaced by arm64 Linux (#482) after the macOS runner pool repeatedly
cancelled cells with zero steps — no macOS evidence was being produced, so
the previous ✅ could not be backed. Historical macOS results for beta.6
remain in the attested packet and in
[`reports/m6-compatibility.md`](https://github.com/ther12k/lugas/blob/main/docs/reports/m6-compatibility.md); they do not
apply to later candidates.

Bun outside **1.4.x (patch releases)** is unsupported: through its own 1.x line, Lugas pins to Bun 1.4 only (native `Bun.serve({ routes })` method-map semantics, spawn timeout properties, filesystem semantics). Other Bun majors are neither tested nor claimed.

## Type checking

| Toolchain | Version | Status |
|---|---|---|
| TypeScript | **7.0.2** (pinned devDependency) | ✅ verified (typecheck + `.test-d.ts` type suites, linux-x64) |

Other TypeScript versions are untested; strict-mode flags in use include
`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`.

## Validators (Standard Schema v1)

| Validator | Declared range | Exact version tested (lock-resolved) | Status |
|---|---|---|---|
| Zod | ^4.4.3 | 4.4.3 | ✅ unit/integration/fuzz suites (linux-x64) |
| Valibot | ^1.4.2 | 1.4.2 | ✅ unit/integration suites (linux-x64) |
| Any Standard Schema v1 implementation | spec ^1.1.0 | 1.1.0 | ✅ structural conformance suite (linux-x64) |

Validator coverage on arm64 and Windows follows the CI matrix (typecheck +
conformance + security only); validator-specific integration suites execute
on x86-64 Linux CI. macOS is not covered by the matrix and is not claimed.

## Browser client (`lugas/client`)

| Environment | Status |
|---|---|
| Prebuilt browser artifact (`lugas/client/browser` → `build/lugas-client.esm.js`) | ✅ shipped in the packed tarball; same-origin real-browser execution verified — see [`reports/issues/M7-005.md`](https://github.com/ther12k/lugas/blob/main/docs/reports/issues/M7-005.md) |
| Bun.build browser target → standalone Node execution with fetch stub | ✅ (linux-x64 CI; no Bun global references permitted by graph check) |
| Real browsers in the per-OS compatibility matrix | ⚠️ not part of the 6-cell matrix — the automation-driven same-origin lane (`tests/browser/`, zero-dependency CDP driver) executes in the Linux verify gate and skips cleanly where no browser binary exists |

## Explicit non-goals / unsupported

- Node.js running the server core or CLI (client bundles remain runtime-neutral).
- Bun ≤ 1.3.x or ≥ 1.5.x.
- Windows path behaviors beyond what Bun itself normalizes.

## How this was verified

- Matrix: `.github/workflows/compatibility.yml` — 3 OS × 2 Bun = 6 cells
  (ubuntu-latest, ubuntu-24.04-arm, windows-latest), all green on `bd656a5`
  and on `1e96d14`
  ([run 47222234638](https://github.com/ther12k/lugas/actions/runs/47222234638),
  14 steps executed in every cell).
  Historical M6 evidence (including the retired macOS cells) remains in
  [`docs/reports/m6-compatibility.md`](https://github.com/ther12k/lugas/blob/main/docs/reports/m6-compatibility.md).
  The later asset-security matrix run
  [34087764865](https://github.com/ther12k/lugas/actions/runs/34087764865)
  tested PR head `418aca29ce8984b7671795e68c9b9867cc543d89`; the landed merge
  baseline is separately `6d335bfa5ffd572dfca15fb14947127d88d57d21`.
  These are distinct provenance fields, and the asset run does not replace the
  historical M6 matrix result.
  Pre-PR M6 candidate evidence remains
  [33000006619](https://github.com/ther12k/lugas/actions/runs/33000006619) @ `5324aee`.
- Local deep verification (full `bun run verify`: build, typecheck, the complete
  test suite incl. security/integration/conformance/docs/golden, and the perf
  gate): linux-x64, Bun 1.4.0, TS 7.0.2. The exact test count is deliberately
  not stated here — it changes every commit and would rot (this line said 605
  while the suite had grown past 1,040). Trust `bun test` output, not this doc.
- Matrix cells run: `bun install --frozen-lockfile`, `bun run typecheck`,
  unit+conformance tests, security tests.
