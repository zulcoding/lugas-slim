# lugas-slim — Google AI Studio development mirror

```text
Repository : zulcoding/lugas-slim
Purpose    : Google AI Studio development mirror (import limit 1000 files)
Source     : zulcoding/lugas
Source SHA : d534d693589a9ac8a8be31cb5ba1c444bde340fe
Upstream   : ther12k/lugas@e6c253e
Status     : NON-CANONICAL / NOT FOR PUBLISH
Release    : Beta.9 DRAFT NOT QUALIFIED
Stable     : HOLD
Files      : 867 (855 manifest + 5 spikes/type-contract + 7 .github restored for typecheck/tests; cap 900 baseline, 950 hard)
```

Manifest (Astra 6.3 High, 2026-12-15, confidence 91/100): INCLUDE `src/** tests/** examples/** scripts/** benchmarks/** website/** docs/** artifacts/** skills/**` + 19 root files (AGENTS, CHANGELOG, README, LICENSE, NOTICE, GOVERNANCE, CONTRIBUTING, SECURITY, SUPPORT, CODE_OF_CONDUCT, package.json, bun.lock, tsconfig.json, tsconfig.dist.json, .gitignore, .bun-version, llms.txt, llms-full.txt, consumer-fixture.ts).
EXCLUDE 383 files: `docs/reports/**` (287, historical evidence), `docs/releases/**` (55, release qualification stays in main repo), `docs/owner-decisions/**` (21), `spikes/**` (13, experiments), `.github/**` (7, no workflows in mirror).
Known limitation: verifiers/tests asserting excluded evidence may fail as SLIM_MISSING_CONTEXT; never delete assertions or fake evidence to go green. Full `bun run verify` in the main repo is mandatory before merge.

## Rules
1. `AGENTS.md` tetap berlaku. Bun-only 1.x, native router, no Elysia/Eden in core.
2. Branch per task. Protected shared files (package.json, bun.lock, src/index.ts, src/client/index.ts, src/testing/index.ts, tsconfig*.json) need approval.
3. No npm publish, no release, no tags, no qualification status change. No perf claims without evidence.
4. New task evidence still goes to `docs/reports/issues/<ID>.md` (exclusion is only for the baseline archive).
5. `zulcoding/lugas` is the source of truth.

## Sync back to a PR
```bash
# in slim: export task-only patch
git diff --binary <SLIM_BASE_SHA>...HEAD > task.patch
# in full repo checkout:
git switch -c feat/<task-id> origin/main
git apply --check task.patch && git apply --index task.patch
bun install --frozen-lockfile && bun run verify
```
Never merge a whole slim branch into the main repo; transfer only task changes + new evidence. Do not carry the 383-file deletion or this README. PR gates unchanged: review >=90 + CI green.
