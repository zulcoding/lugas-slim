#!/usr/bin/env bun
/**
 * Fast inner-loop test run (CA-26): all suites except the subprocess-heavy
 * consumer files, which belong to `bun run verify:consumers`. Extra argv is
 * forwarded to `bun test` (e.g. `bun run test tests/unit/`).
 * `bun run verify` runs this gate AND the consumer gate fail-closed.
 */
import { resolve } from "node:path";
import { mainTestCommand } from "./consumer-gate";

const root = resolve(import.meta.dir, "..");
const proc = Bun.spawn(mainTestCommand(Bun.argv.slice(2)), { cwd: root, stdout: "inherit", stderr: "inherit" });
process.exit(await proc.exited);
