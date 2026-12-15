/**
 * CA-22 salvage regressions: serve() validation order + rollback, traffic
 * gate settling, lifecycle slot keying, health/OpenAPI path ownership.
 * Adapted to current main (not cherry-picked from 3b8e1e7).
 */
import { describe, expect, test } from "bun:test";
import { defineApp, route, service, websocket } from "../../src";

const okRoute = { "/work": { GET: route({ handler: () => Response.json({ ok: true }) }) } };

/** Diagnostic codes ride on error.code, not the message — pin the code. */
function expectDiagnosticCode(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as { code?: string }).code).toBe(code);
  expect((thrown as Error).message).toMatch(/collides/);
}

describe("CA-22 serve() validation order + rollback", () => {
  test("1. invalid body config (LUGAS_BODY_003) rejects before lifecycle init", () => {
    let initCount = 0;
    const app = defineApp({
      bodyBudget: 1_000,
      services: { db: service({ name: "db", value: {}, init: () => { initCount += 1; } }) },
      routes: okRoute,
    });
    expect(() => app.serve({ port: 0, maxRequestBodySize: 10 })).toThrow(/LUGAS_BODY_003|ceiling/);
    expect(initCount).toBe(0);
  });

  test("2. invalid WS config (LUGAS_WS_002) rejects before lifecycle init", () => {
    let initCount = 0;
    const app = defineApp({
      services: { db: service({ name: "db", value: {}, init: () => { initCount += 1; } }) },
      routes: { "/ws": { GET: websocket({ message: () => {} }) } },
    });
    expect(() => app.serve({ port: 0, websocket: { message: () => {} } } as never)).toThrow(/LUGAS_WS_002|websocket/);
    expect(initCount).toBe(0);
  });

  test("3. Bun.serve() bind failure runs no init and needs no rollback (bind-first)", async () => {
    const blocker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const events: string[] = [];
    try {
      const app = defineApp({
        services: {
          a: service({ name: "a", value: {}, init: () => { events.push("init a"); }, dispose: () => { events.push("dispose a"); } }),
          b: service({
            name: "b",
            value: {},
            init: () => { events.push("init b"); },
            dispose: () => { events.push("dispose b"); throw new Error("dispose b failed"); },
          }),
        },
        routes: okRoute,
      });
      let thrown: unknown;
      try {
        app.serve({ port: blocker.port! });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).not.toContain("dispose b failed");
      // No init ran, so nothing exists to roll back — and no async
      // disposal can land on a later retry (Dot P1, test 7c).
      await Bun.sleep(50);
      expect(events).toEqual([]);
    } finally {
      blocker.stop(true);
    }
  });

  test("4. partial init failure rolls back only initialized services", async () => {
    const disposed: string[] = [];
    const app = defineApp({
      services: {
        a: service({ name: "a", value: {}, init: () => {}, dispose: () => { disposed.push("a"); } }),
        b: service({
          name: "b",
          value: {},
          init: () => { throw new Error("init b failed"); },
          dispose: () => { disposed.push("b"); },
        }),
      },
      routes: okRoute,
    });
    const server = app.serve({ port: 0, development: false });
    try {
      await expect(server.lugasLifecycle.ready).rejects.toThrow("init b failed");
      expect(disposed).toEqual(["a"]);
    } finally {
      await server.lugasLifecycle.shutdown("test");
    }
    expect(disposed).toEqual(["a"]); // shutdown must not dispose twice
  });
});

describe("CA-22 traffic gate settling", () => {
  test("5. with lifecycle services gate starts unsettled, settles after init", async () => {
    let resolveInit!: () => void;
    const app = defineApp({
      health: true,
      services: {
        db: service({ name: "db", value: {}, init: () => new Promise<void>((r) => { resolveInit = r; }) }),
      },
      routes: okRoute,
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const before = await fetch(`${server.url.origin}/ready`);
      expect(before.status).toBe(503);
      const workPromise = fetch(`${server.url.origin}/work`);
      const held = await Promise.race([
        workPromise.then(() => "completed" as const),
        Bun.sleep(75).then(() => "held" as const),
      ]);
      expect(held).toBe("held");
      resolveInit();
      await server.lugasLifecycle.ready;
      const work = await workPromise;
      expect(work.status).toBe(200);
      const after = await fetch(`${server.url.origin}/ready`);
      expect(after.status).toBe(200);
    } finally {
      resolveInit();
      await server.lugasLifecycle.shutdown("test");
    }
  });

  test("6. without lifecycle services gate is settled immediately", async () => {
    const app = defineApp({ health: true, routes: okRoute });
    const server = app.serve({ port: 0, development: false });
    try {
      const res = await fetch(`${server.url.origin}/ready`);
      expect(res.status).toBe(200);
      const work = await fetch(`${server.url.origin}/work`);
      expect(work.status).toBe(200);
    } finally {
      await server.lugasLifecycle.shutdown("test");
    }
  });

  test("7. second serve() does not reset a settled gate", async () => {
    let initCalls = 0;
    let resolveSecondInit!: () => void;
    const app = defineApp({
      health: true,
      services: {
        db: service({
          name: "db",
          value: {},
          init: () => {
            initCalls += 1;
            if (initCalls === 2) return new Promise<void>((r) => { resolveSecondInit = r; });
          },
        }),
      },
      routes: okRoute,
    });
    const first = app.serve({ port: 0, development: false });
    await first.lugasLifecycle.ready;
    const second = app.serve({ port: 0, development: false });
    try {
      // Second init is still pending, but the settled gate must not re-hold.
      const ready = await fetch(`${second.url.origin}/ready`);
      expect(ready.status).toBe(200);
      const work = await fetch(`${second.url.origin}/work`);
      expect(work.status).toBe(200);
    } finally {
      resolveSecondInit();
      await second.lugasLifecycle.shutdown("test");
      await first.lugasLifecycle.shutdown("test");
    }
  });

  test("7b. Bun.serve() failure does not settle gate; retry re-arms until init resolves", async () => {
    const blocker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    let initCalls = 0;
    let resolveRetryInit!: () => void;
    const disposed: string[] = [];
    const app = defineApp({
      health: true,
      services: {
        db: service({
          name: "db",
          value: {},
          init: () => {
            initCalls += 1;
            // Bind-first: the failed attempt never inits; the retry init
            // (call 1) stays pending.
            return new Promise<void>((r) => { resolveRetryInit = r; });
          },
          dispose: () => { disposed.push("db"); },
        }),
      },
      routes: okRoute,
    });
    let server: ReturnType<typeof app.serve> | undefined;
    try {
      // Bun.serve() throws (EADDRINUSE) before any init (bind-first).
      expect(() => app.serve({ port: blocker.port! })).toThrow();
      expect(initCalls).toBe(0);
      expect(disposed).toEqual([]);
      // Retry with pending async init: gate must be armed unsettled, not
      // settled by anything from the failed attempt.
      server = app.serve({ port: 0, development: false });
      const readyBefore = await fetch(`${server.url.origin}/ready`);
      expect(readyBefore.status).toBe(503);
      const workPromise = fetch(`${server.url.origin}/work`);
      const held = await Promise.race([
        workPromise.then(() => "completed" as const),
        Bun.sleep(75).then(() => "held" as const),
      ]);
      expect(held).toBe("held");
      resolveRetryInit();
      await server.lugasLifecycle.ready;
      const work = await workPromise;
      expect(work.status).toBe(200);
      const readyAfter = await fetch(`${server.url.origin}/ready`);
      expect(readyAfter.status).toBe(200);
    } finally {
      blocker.stop(true);
      if (server !== undefined) {
        resolveRetryInit();
        await server.lugasLifecycle.shutdown("test");
      }
    }
  });

  test("7c. immediate retry in catch after bind failure: old rollback must not dispose the retry's service", async () => {
    const blocker = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const db = { open: false };
    let initCalls = 0;
    let disposeCalls = 0;
    const app = defineApp({
      health: true,
      services: {
        db: service({
          name: "db",
          value: db,
          init: () => { initCalls += 1; db.open = true; },
          // Async dispose: a rollback from the failed attempt lands late.
          dispose: async () => { disposeCalls += 1; await Bun.sleep(20); db.open = false; },
        }),
      },
      routes: {
        "/work": { GET: route({ handler: () => Response.json({ open: db.open }) }) },
      },
    });
    let server: ReturnType<typeof app.serve> | undefined;
    try {
      try {
        app.serve({ port: blocker.port! });
        throw new Error("expected bind failure");
      } catch {
        // Immediate retry in the catch, WITHOUT waiting for any rollback
        // disposal from the failed attempt to settle.
        server = app.serve({ port: 0, development: false });
      }
      await server.lugasLifecycle.ready;
      // Give a late rollback dispose every chance to land before probing.
      await Bun.sleep(75);
      const ready = await fetch(`${server.url.origin}/ready`);
      expect(ready.status).toBe(200);
      const work = await fetch(`${server.url.origin}/work`);
      expect(work.status).toBe(200);
      expect(await work.json()).toEqual({ open: true });
      expect(initCalls).toBe(1); // bind failure must not have run init at all
      expect(disposeCalls).toBe(0);
    } finally {
      blocker.stop(true);
      if (server !== undefined) await server.lugasLifecycle.shutdown("test");
    }
  });
});

describe("CA-22 lifecycle slot keying", () => {
  test("8. map key != descriptor name resolves on slots[key]", async () => {
    const app = defineApp({
      services: {
        primary: service({ name: "postgres", value: { id: "primary-value" }, init: () => {} }),
      },
      routes: {
        "/who": {
          GET: route({ handler: (ctx) => Response.json({ id: (ctx.services as any).primary?.id ?? null }) }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      await server.lugasLifecycle.ready;
      const res = await fetch(`${server.url.origin}/who`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: "primary-value" });
    } finally {
      await server.lugasLifecycle.shutdown("test");
    }
  });

  test("9. same descriptor name under distinct keys does not collide", async () => {
    const disposed: string[] = [];
    const make = (id: string) =>
      service({
        name: "postgres",
        value: { id },
        init: () => {},
        dispose: () => { disposed.push(id); },
      });
    const app = defineApp({
      services: { primaryDb: make("primary"), replicaDb: make("replica") },
      routes: {
        "/who": {
          GET: route({
            handler: (ctx) =>
              Response.json({
                primary: (ctx.services as any).primaryDb?.id ?? null,
                replica: (ctx.services as any).replicaDb?.id ?? null,
              }),
          }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      await server.lugasLifecycle.ready;
      const res = await fetch(`${server.url.origin}/who`);
      expect(await res.json()).toEqual({ primary: "primary", replica: "replica" });
    } finally {
      const outcome = await server.lugasLifecycle.shutdown("test");
      expect(outcome.disposalCompleted).toBe(true);
      expect(outcome.disposalFailures).toEqual([]);
    }
    expect(disposed).toEqual(["replica", "primary"]);
  });

  test("9b. __proto__ map key fills an own slot, no prototype mutation", async () => {
    const app = defineApp({
      services: Object.fromEntries([
        ["__proto__", service({ name: "db", value: { id: "proto-value" }, init: () => {} })],
      ]),
      routes: {
        "/who": {
          GET: route({
            handler: (ctx) =>
              Response.json({
                own: Object.prototype.hasOwnProperty.call(ctx.services, "__proto__"),
                id: (ctx.services as any)["__proto__"]?.id ?? null,
              }),
          }),
        },
      },
    } as never);
    const server = app.serve({ port: 0, development: false });
    try {
      await server.lugasLifecycle.ready;
      const res = await fetch(`${server.url.origin}/who`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ own: true, id: "proto-value" });
      expect(({} as any).id).toBeUndefined();
    } finally {
      await server.lugasLifecycle.shutdown("test");
    }
  });
});

describe("CA-22 health/OpenAPI generated-path ownership", () => {
  const openapi = { document: { title: "t", version: "1" } } as never;

  test("10a. health path colliding with openapi doc path fails closed", () => {
    expectDiagnosticCode(
      () => defineApp({ openapi, health: { livenessPath: "/openapi.json", readinessPath: "/ready" }, routes: okRoute }),
      "LUGAS_OPENAPI_002",
    );
  });

  test("10b. openapi UI path colliding with health readiness fails closed (reverse order)", () => {
    expectDiagnosticCode(
      () =>
        defineApp({
          health: true,
          openapi: { document: { title: "t", version: "1" }, ui: { path: "/ready" } } as never,
          routes: okRoute,
        }),
      "LUGAS_OPENAPI_002",
    );
  });

  test("10c. trailing-slash variant cannot bypass cross-validation", () => {
    expectDiagnosticCode(
      () => defineApp({ openapi, health: { livenessPath: "/health", readinessPath: "/openapi.json/" }, routes: okRoute }),
      "LUGAS_OPENAPI_002",
    );
  });

  test("10e. health path colliding with a user route fails closed (LUGAS_HEALTH_002)", () => {
    expectDiagnosticCode(
      () => defineApp({ health: { livenessPath: "/work", readinessPath: "/ready" }, routes: okRoute }),
      "LUGAS_HEALTH_002",
    );
  });

  test("10f. multi-slash root path cannot bypass cross-validation", () => {
    expectDiagnosticCode(
      () =>
        defineApp({
          health: { livenessPath: "//", readinessPath: "/ready" },
          routes: { "/": { GET: route({ handler: () => Response.json({ ok: true }) }) } },
        }),
      "LUGAS_HEALTH_002",
    );
  });

  test("10d. distinct generated paths still mount", async () => {
    const app = defineApp({ openapi, health: true, routes: okRoute });
    const server = app.serve({ port: 0, development: false });
    try {
      expect((await fetch(`${server.url.origin}/health`)).status).toBe(200);
      expect((await fetch(`${server.url.origin}/ready`)).status).toBe(200);
      expect((await fetch(`${server.url.origin}/openapi.json`)).status).toBe(200);
    } finally {
      await server.lugasLifecycle.shutdown("test");
    }
  });
});
