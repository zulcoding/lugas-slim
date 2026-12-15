#!/usr/bin/env bun
/**
 * Consumer subprocess gate (CA-26): runs only the npm pack / tsc consumer
 * suites with an explicit per-test timeout. Invoked directly via
 * `bun run verify:consumers` and fail-closed from `bun run verify`.
 * Fails closed if a listed suite is missing — a renamed file must never
 * silently shrink the gate.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CONSUMER_TEST_FILES, consumerTestCommand } from "./consumer-gate";

const root = resolve(import.meta.dir, "..");
const missing = CONSUMER_TEST_FILES.filter((file) => !existsSync(resolve(root, file)));
if (missing.length > 0) {
  console.error(`verify:consumers FAILED — missing consumer suite(s): ${missing.join(", ")}`);
  process.exit(1);
}

const proc = Bun.spawn(consumerTestCommand(), { cwd: root, stdout: "inherit", stderr: "inherit" });
process.exit(await proc.exited);
