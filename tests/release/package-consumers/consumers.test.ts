/**
 * Beta package-consumer proof (M6-003 / M6R1-006).
 *
 * Runs the same consumer checks as `bun run release:package:rehearse`
 * against the staged tarball, but as a regular test file so regressions
 * surface in the normal verify gate. Heavy lifting (packing, installing,
 * artifact emission) stays in the rehearsal script; this suite exercises
 * each consumer path through a freshly packed tarball to keep parity.
 *
 * Skips cleanly when npm is unavailable (documented, not silently passed).
 */
import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// #447 (2026-11-27): the literal "0.1.0-beta.1" drifted from the candidate
// identity; stage from the single source of truth like the rehearsal does.
import { CANDIDATE_VERSION as BETA_VERSION } from "../../../scripts/release/candidate-version";

const ROOT = resolve(import.meta.dir, "../../..");
// M7-005: the staged tarball carries the prebuilt browser artifact, mirroring
// the rehearsal's Stage 1b, so consumers exercise the shipped bytes.
const { buildBrowserClient } = await import("../../../scripts/release/build-browser-client");

interface Staged {
  stage: string;
  tgzPath: string;
}

async function stageTarball(): Promise<Staged | null> {
  const probe = Bun.spawnSync(["npm", "--version"], { stdout: "pipe", stderr: "pipe" });
  if (probe.exitCode !== 0) return null;

  const stage = mkdtempSync(join(tmpdir(), "lugas-beta-test-"));
  const stagePkg = join(stage, "package");
  mkdirSync(stagePkg, { recursive: true });
  cpSync(ROOT, stagePkg, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(ROOT.length);
      if (!rel || rel === "/") return true;
      return (
        !rel.includes("/node_modules/") && !rel.endsWith("/node_modules") &&
        !rel.includes("/.worktrees/") && !rel.endsWith("/.worktrees") &&
        !rel.includes("/.git/") && !rel.endsWith("/.git") &&
        !rel.startsWith("/benchmarks/results/") &&
        !rel.startsWith("/docs/releases/")
      );
    },
  });
  const pkgPath = join(stagePkg, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    version: string;
    private?: boolean;
    scripts: Record<string, string>;
  } & Record<string, unknown>;
  // Mirror the canonical rehearsal staging transformation (#278/#283):
  // candidate version, shippable metadata, and the CLI bin mapping.
  pkg.version = BETA_VERSION;
  delete pkg.scripts["release:package:rehearse"];
  delete pkg.private;
  pkg.publishConfig = { access: "public" };
  pkg.bin = { lugas: "./dist/cli/main.js" };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const { buildDist } = await import("../../../scripts/release/build-dist");
  await buildDist({ sourceRoot: stagePkg, version: BETA_VERSION });
  await buildBrowserClient(join(stagePkg, "build"), stagePkg);

  try {
    const out = execSync("npm pack --json", { cwd: stagePkg, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const parsed = JSON.parse(out) as Array<{ filename: string }>;
    return { stage, tgzPath: join(stagePkg, parsed[0]!.filename) };
  } catch {
    rmSync(stage, { recursive: true, force: true });
    return null;
  }
}

function installConsumer(stage: string, name: string, tgzPath: string): string {
  const dir = join(stage, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, private: true }, null, 2),
  );
  execSync(`bun install --no-save ${tgzPath}`, { cwd: dir, stdio: "pipe" });
  return dir;
}

function npmAvailable(): boolean {
  if (Bun.which("npm") === null) return false;
  const probe = Bun.spawnSync(["npm", "--version"], { stdout: "pipe", stderr: "pipe" });
  return probe.exitCode === 0 && new TextDecoder().decode(probe.stdout).trim() !== "";
}

describe.skipIf(!npmAvailable())("beta package consumers (M6R1-006)", () => {
  test("npm pack produces a valid tarball for consumers", async () => {
    const stagedLocal = await stageTarball();
    expect(stagedLocal).not.toBeNull();
    if (!stagedLocal) return;
    expect(existsSync(stagedLocal.tgzPath)).toBe(true);
    rmSync(stagedLocal.stage, { recursive: true, force: true });
  });

  test("server consumer runs an app from the packed beta tarball", async () => {
    const staged2 = await stageTarball();
    if (!staged2) throw new Error("stage failed");
    const { stage, tgzPath } = staged2;
    try {
      const dir = installConsumer(stage, "t-server", tgzPath);
      writeFileSync(
        join(dir, "app.ts"),
        `import { defineApp, route, json } from "lugas";
const app = defineApp({ routes: { "/ping": { GET: route({ handler: () => json(200, { pong: true }) }) } } });
console.log("OK format=" + app.manifest.format);`,
      );
      const proc = Bun.spawnSync([process.execPath, "run", "app.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const stdout = new TextDecoder().decode(proc.stdout).trim();
      expect(proc.exitCode).toBe(0);
      expect(stdout).toContain("OK format=lugas-manifest-v1");
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  test("client consumer bundles and runs in Node from the packed beta tarball", async () => {
    const staged2 = await stageTarball();
    if (!staged2) throw new Error("stage failed");
    const { stage, tgzPath } = staged2;
    try {
      const dir = installConsumer(stage, "t-client", tgzPath);
      writeFileSync(
        join(dir, "entry.ts"),
        `import { createClient } from "lugas/client";
const c = createClient({ baseUrl: "https://x.test" });
if (typeof c.get !== "function") throw new Error("bad client");`,
      );
      const outDir = join(dir, "dist");
      const bundle = await Bun.build({ entrypoints: [join(dir, "entry.ts")], target: "browser", outdir: outDir });
      expect(bundle.success).toBe(true);
      const js = readdirSync(outDir).find((f) => f.endsWith(".js"));
      expect(js).toBeDefined();
      const smoke = Bun.spawnSync(["node", "-e", `globalThis.fetch=async()=>new Response('{}');import('./dist/${js}').then(()=>console.log('NODE-RUN-OK')).catch(e=>{console.error(e);process.exit(1)})`], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(new TextDecoder().decode(smoke.stdout).trim()).toBe("NODE-RUN-OK");
      expect(smoke.exitCode).toBe(0);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  test("testing consumer round-trips createTestServer from the packed beta tarball", async () => {
    const staged2 = await stageTarball();
    if (!staged2) throw new Error("stage failed");
    const { stage, tgzPath } = staged2;
    try {
      const dir = installConsumer(stage, "t-testing", tgzPath);
      writeFileSync(
        join(dir, "probe.ts"),
        `import { createTestServer } from "lugas/testing";
import { defineApp, route, json } from "lugas";
const app = defineApp({ routes: { "/hi": { GET: route({ handler: () => json(200, { hello: "world" }) }) } } });
const server = createTestServer(app, { port: 0 });
const res = await server.fetch("/hi");
const body = (await res.json()) as { hello: string };
if (res.status !== 200 || body.hello !== "world") throw new Error("mismatch");
await server.stop();
console.log("TESTING-OK");`,
      );
      const proc = Bun.spawnSync([process.execPath, "run", "probe.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      expect(new TextDecoder().decode(proc.stdout).trim()).toBe("TESTING-OK");
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  test("packed export map exposes root, client, prebuilt browser artifact, and testing subpaths", async () => {
    const staged2 = await stageTarball();
    if (!staged2) throw new Error("stage failed");
    const { stage, tgzPath } = staged2;
    try {
      const dir = installConsumer(stage, "t-freeze", tgzPath);
      const installedExports = JSON.parse(readFileSync(join(dir, "node_modules/lugas/package.json"), "utf8")) as { exports: Record<string, unknown>; version: string };
      expect(installedExports.version).toBe(BETA_VERSION);
      expect(Object.keys(installedExports.exports).sort()).toEqual([".", "./client", "./client/browser", "./drizzle", "./testing"]);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  test("CLI executes a real route inspection through the installed bin link", async () => {
    const stagedLocal = await stageTarball();
    if (!stagedLocal) throw new Error("stage failed");
    const dir = installConsumer(stagedLocal.stage, "t-cli", stagedLocal.tgzPath);
    try {
      writeFileSync(
        join(dir, "fixture-app.ts"),
        `import { defineApp, route, text } from "lugas";
export default defineApp({ routes: { "/x": { GET: route({ handler: () => text(200, "ok") }) } } });`,
      );
      const bin = join(dir, "node_modules", ".bin", "lugas");
      expect(existsSync(bin)).toBe(true);
      const proc = Bun.spawnSync([process.execPath, bin, "routes", join(dir, "fixture-app.ts")], {
        cwd: dir, stdout: "pipe", stderr: "pipe",
      });
      const stdout = new TextDecoder().decode(proc.stdout);
      expect(proc.exitCode).toBe(0);
      expect(stdout).toContain("lugas-manifest");
      expect(stdout).toContain("/x");
    } finally {
      rmSync(stagedLocal.stage, { recursive: true, force: true });
    }
  });

  test("CA-22 regressions hold in the installed tarball", async () => {
    const staged = await stageTarball();
    if (!staged) throw new Error("stage failed");
    const { stage, tgzPath } = staged;
    try {
      const dir = installConsumer(stage, "t-ca22", tgzPath);
      writeFileSync(
        join(dir, "probe.ts"),
        `import { defineApp, route, service } from "lugas";

const resolved = Bun.resolveSync("lugas", process.cwd());
if (!resolved.endsWith("/node_modules/lugas/dist/index.js")) {
  throw new Error("probe must run installed dist, resolved: " + resolved);
}

function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

function thrown(fn: () => unknown, label: string): Error & { code?: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error(label + ": expected an error");
}

const options = { port: 0, development: false };
const get = (server: { url: URL }, path: string) =>
  fetch(server.url.origin + path, { signal: AbortSignal.timeout(5_000) });

async function status(server: { url: URL }, path: string) {
  const res = await get(server, path);
  await res.text();
  return res.status;
}

const watchdog = setTimeout(() => {
  console.error("CA-22 installed probe timed out");
  process.exit(1);
}, 20_000);

try {
  // Validation and bind failures must not touch lifecycle; retry also checks slot keying.
  let initCount = 0;
  let disposeCount = 0;
  const primary = { id: "primary", open: false };
  const app = defineApp({
    bodyBudget: 1_000,
    services: {
      primaryDb: service({
        name: "postgres",
        value: primary,
        init: () => { initCount++; primary.open = true; },
        dispose: () => { disposeCount++; primary.open = false; },
      }),
      replicaDb: service({
        name: "postgres",
        value: { id: "replica" },
        init: () => { initCount++; },
        dispose: () => { disposeCount++; },
      }),
    },
    routes: {
      "/work": {
        GET: route({
          handler: (ctx) => {
            const slots = ctx.services as {
              primaryDb?: { id: string; open: boolean };
              replicaDb?: { id: string };
            };
            return Response.json({
              open: slots.primaryDb?.open,
              primary: slots.primaryDb?.id,
              replica: slots.replicaDb?.id,
            });
          },
        }),
      },
    },
  });
  // No development:false here: Bun treats it as reusePort cluster mode,
  // which would let the app bind the same port instead of failing.
  const blocker = Bun.serve({ port: 0, fetch: () => new Response("occupied") });
  let server: ReturnType<typeof app.serve> | undefined;
  try {
    const body = thrown(() => {
      server = app.serve({ ...options, maxRequestBodySize: 10 });
    }, "body ceiling");
    check(body.code === "LUGAS_BODY_003" ||
      (body.code === undefined && /\bLUGAS_BODY_003\b/.test(body.message)),
      "wrong body ceiling diagnostic: " + body.message);
    check(initCount === 0, "invalid body ceiling ran init");

    const bind = thrown(() => {
      server = app.serve({ ...options, port: blocker.port! });
    }, "occupied port");
    check(/EADDRINUSE|in use/i.test(bind.message) && bind.message.includes(String(blocker.port)),
      "occupied-port failure was not a bind error: " + bind.message);
    check(initCount === 0 && disposeCount === 0, "failed bind touched lifecycle");

    server = app.serve(options);
    await server.lugasLifecycle.ready;
    const res = await get(server, "/work");
    check(res.status === 200, "retry /work did not return 200");
    const slots = await res.json();
    check(slots.open === true, "service was not open after immediate retry");
    check(initCount === 2 && disposeCount === 0, "retry lifecycle counts wrong");
    check(slots.primary === "primary" && slots.replica === "replica",
      "services were not keyed by primaryDb and replicaDb");
  } finally {
    blocker.stop(true);
    await server?.lugasLifecycle.shutdown("test");
  }

  let initCalls = 0;
  let workCalls = 0;
  const firstInit = Promise.withResolvers<void>();
  const secondInit = Promise.withResolvers<void>();
  const routes = {
    "/work": {
      GET: route({ handler: () => { workCalls++; return new Response("work"); } }),
    },
  };
  const gated = defineApp({
    health: true,
    routes,
    services: {
      db: service({
        name: "db",
        value: {},
        init: () => (++initCalls === 1 ? firstInit.promise : secondInit.promise),
      }),
    },
  });

  const first = gated.serve(options);
  try {
    let workSettled = false;
    const work = status(first, "/work").finally(() => { workSettled = true; });
    void work.catch(() => {}); // Observed below; polling must not leave an unhandled rejection.
    const deadline = Date.now() + 5_000;
    while (first.pendingRequests === 0 && !workSettled && Date.now() < deadline) {
      await Bun.sleep(1);
    }
    check(first.pendingRequests > 0 && !workSettled && workCalls === 0,
      "/work was not held in flight during init");
    check((await status(first, "/ready")) === 503, "/ready did not return 503 during init");
    check(!workSettled && workCalls === 0, "/work escaped the gate before init resolved");

    firstInit.resolve();
    await first.lugasLifecycle.ready;
    check((await work) === 200 && workCalls === 1, "held /work did not complete after init");
    check((await status(first, "/ready")) === 200, "/ready did not recover after init");

    const second = gated.serve(options);
    try {
      check((await status(second, "/ready")) === 200, "second serve reset readiness");
      check((await status(second, "/work")) === 200 && workCalls === 2,
        "second serve re-gated /work");
      check(initCalls === 2, "second serve did not exercise a second init");
    } finally {
      secondInit.resolve();
      await second.lugasLifecycle.shutdown("test");
    }
  } finally {
    firstInit.resolve();
    await first.lugasLifecycle.shutdown("test");
  }

  check(thrown(() => defineApp({
    openapi: { document: { title: "t", version: "1" } },
    health: { livenessPath: "/openapi.json", readinessPath: "/ready" },
    routes,
  }), "OpenAPI/health collision").code === "LUGAS_OPENAPI_002", "wrong OpenAPI collision code");

  check(thrown(() => defineApp({
    health: { livenessPath: "/work", readinessPath: "/ready" },
    routes,
  }), "health/user route collision").code === "LUGAS_HEALTH_002", "wrong health collision code");
} finally {
  clearTimeout(watchdog);
}

console.log("CA22-ARTIFACT-OK");`,
      );
      const proc = Bun.spawnSync([process.execPath, "--conditions=lugas-dist", "run", "probe.ts"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new TextDecoder().decode(proc.stdout).trim();
      if (proc.exitCode !== 0 || !stdout.split(/\r?\n/).includes("CA22-ARTIFACT-OK")) {
        const stderr = new TextDecoder().decode(proc.stderr);
        throw new Error(
          `CA-22 installed probe failed (exit ${proc.exitCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
});
