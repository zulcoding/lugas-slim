/**
 * M7-003 — application-default and route-specific body budgets (ADR-0019).
 *
 * SEC-001: route override, app default, or 1 MiB parser default, clamped
 * per request by the configured serve-time ceiling. Explicit above-ceiling
 * budgets fail at startup. Lugas-level rejections use a 413 Problem
 * Details envelope, distinct from Bun's bare transport 413. Budgets on
 * routes without a declared body are rejected at startup (accepted narrower
 * form); no handler/validation execution on budget rejection.
 */
import { describe, expect, test } from "bun:test";
import { defineApp, form, json, route } from "../../src";
import { DEFAULT_BODY_BUDGET_BYTES, registerServerCeiling, resolveEffectiveBudget, createBudgetsContext } from "../../src/internal/body-budget";
import { compileRoute } from "../../src/internal/compile-route";
import { parseFormBody } from "../../src/internal/parse-form-body";
import { parseJsonBody } from "../../src/internal/parse-json-body";

const post = (url: string, body: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });

const acceptingSchema = (onValidate: () => void) => ({
  "~standard": {
    version: 1 as const,
    vendor: "lugas.test",
    validate: (value: unknown) => {
      onValidate();
      return { value };
    },
  },
});

const jsonBody = (size: number) => JSON.stringify({ v: "x".repeat(size - JSON.stringify({ v: "" }).length) });

const multipartBoundary = "lugas-budget-boundary";
const multipartPrefix = `--${multipartBoundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.txt"\r\nContent-Type: text/plain\r\n\r\n`;
const multipartSuffix = `\r\n--${multipartBoundary}--\r\n`;
const multipartOverhead = Buffer.byteLength(multipartPrefix + multipartSuffix);
const multipartBody = (size: number) => multipartPrefix + "x".repeat(size - multipartOverhead) + multipartSuffix;

const bodyCases = [
  {
    name: "JSON",
    contentType: "application/json",
    makeBody: jsonBody,
    descriptor: acceptingSchema,
    parse: (request: Request) => parseJsonBody(request),
  },
  {
    name: "multipart",
    contentType: `multipart/form-data; boundary=${multipartBoundary}`,
    makeBody: multipartBody,
    descriptor: () => form(),
    parse: (request: Request) => parseFormBody(request, form(), undefined),
  },
];

async function expectBudgetProblem(response: Response) {
  expect(response.status).toBe(413);
  expect(response.headers.get("content-type")).toContain("application/problem+json");
  expect(await response.json()).toMatchObject({ status: 413, code: "BODY_BUDGET_EXCEEDED" });
}

const zodishSchema = { "~standard": { version: 1, vendor: "lugas.test", validate: (v: unknown) => ({ value: v }) } } as never;

describe("M7-003 body budgets", () => {
  test("selection and clamping: override relaxes the default, never the ceiling", () => {
    const ctx = createBudgetsContext(1_000);
    expect(resolveEffectiveBudget(undefined, ctx)).toBe(1_000); // app default applies
    expect(resolveEffectiveBudget(5_000, ctx)).toBe(5_000); // override relaxes default
    const listener = {};
    registerServerCeiling(ctx, listener, 2_000);
    expect(resolveEffectiveBudget(undefined, ctx, listener)).toBe(1_000);
    expect(resolveEffectiveBudget(5_000, ctx, listener)).toBe(2_000); // clamped to that listener's ceiling
    expect(resolveEffectiveBudget(5_000, ctx)).toBe(5_000); // no listener: no ceiling clamp
    expect(resolveEffectiveBudget(5_000, ctx, {})).toBe(5_000); // unknown listener: no clamp
    const defaultCtx = createBudgetsContext(undefined);
    const uploadBudget = DEFAULT_BODY_BUDGET_BYTES + 100;
    expect(resolveEffectiveBudget(undefined, defaultCtx)).toBe(1024 * 1024);
    expect(resolveEffectiveBudget(uploadBudget, defaultCtx)).toBe(uploadBudget);
    expect(resolveEffectiveBudget(undefined, createBudgetsContext(uploadBudget))).toBe(uploadBudget);
    const smallListener = {};
    registerServerCeiling(defaultCtx, smallListener, 64);
    expect(resolveEffectiveBudget(undefined, defaultCtx, smallListener)).toBe(64);
    expect(resolveEffectiveBudget(uploadBudget, defaultCtx, smallListener)).toBe(64);
    expect(resolveEffectiveBudget(undefined, defaultCtx)).toBe(1024 * 1024); // other listeners unaffected
  });

  for (const { name, contentType, makeBody, descriptor, parse } of bodyCases) {
    test(`${name} default budget: below and at 1 MiB pass, 1 MiB + 1 rejects before validation and handling`, async () => {
      let validations = 0;
      let handlerRuns = 0;
      const app = defineApp({
        routes: {
          "/upload": {
            POST: route({
              body: descriptor(() => { validations += 1; }),
              handler: () => {
                handlerRuns += 1;
                return new Response(null, { status: 204 });
              },
            }),
          },
        },
      });
      const server = app.serve({ port: 0, development: false });
      try {
        const url = new URL("/upload", server.url).href;
        for (const size of [DEFAULT_BODY_BUDGET_BYTES - 1, DEFAULT_BODY_BUDGET_BYTES, DEFAULT_BODY_BUDGET_BYTES + 1]) {
          const body = makeBody(size);
          expect(Buffer.byteLength(body)).toBe(size);
          const response = await post(url, body, { "content-type": contentType });
          if (size <= DEFAULT_BODY_BUDGET_BYTES) expect(response.status).toBe(204);
          else await expectBudgetProblem(response);
        }
        expect(handlerRuns).toBe(2);
        if (name === "JSON") expect(validations).toBe(2);
      } finally {
        server.stop(true);
      }
    });

    test(`${name} parser without a budget counts streamed bytes at the same boundary`, async () => {
      for (const size of [DEFAULT_BODY_BUDGET_BYTES, DEFAULT_BODY_BUDGET_BYTES + 1]) {
        const payload = new TextEncoder().encode(makeBody(size));
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(payload.subarray(0, size - 1));
            controller.enqueue(payload.subarray(size - 1));
            controller.close();
          },
        });
        const request = new Request("http://localhost/upload", {
          method: "POST", headers: { "content-type": contentType }, body,
        });
        expect(request.headers.has("content-length")).toBe(false);
        const result = await parse(request);
        if (size === DEFAULT_BODY_BUDGET_BYTES) expect(result.ok).toBe(true);
        else if (!result.ok) await expectBudgetProblem(result.response);
        else throw new Error("parser accepted a streamed body above the default budget");
      }
    });

    test(`${name} parser without a budget refuses oversized Content-Length before pulling`, async () => {
      let pulls = 0;
      const body = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.close();
        },
      }, { highWaterMark: 0 });
      const result = await parse(new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": contentType, "content-length": String(DEFAULT_BODY_BUDGET_BYTES + 1) },
        body,
      }));
      if (result.ok) throw new Error("parser accepted an oversized Content-Length");
      await expectBudgetProblem(result.response);
      expect(pulls).toBe(0);
    });

    test(`${name} parser refuses a Content-Length beyond the finite numeric range before pulling`, async () => {
      // Number("999…") is Infinity; the pre-read refusal must not depend on
      // finite numeric conversion (Astra SEC-001 review B1).
      let pulls = 0;
      const body = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.close();
        },
      }, { highWaterMark: 0 });
      const result = await parse(new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": contentType, "content-length": "9".repeat(400) },
        body,
      }));
      if (result.ok) throw new Error("parser accepted an overflowing Content-Length");
      await expectBudgetProblem(result.response);
      expect(pulls).toBe(0);
    });

    test(`${name} parser counts streamed bytes past an understated Content-Length and stops pulling`, async () => {
      let pulls = 0;
      let cancelled = false;
      const chunk = new TextEncoder().encode(makeBody(DEFAULT_BODY_BUDGET_BYTES + 1));
      const body = new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });
      const result = await parse(new Request("http://localhost/upload", {
        method: "POST",
        headers: { "content-type": contentType, "content-length": "1" },
        body,
      }));
      if (result.ok) throw new Error("parser trusted an understated Content-Length");
      await expectBudgetProblem(result.response);
      expect(cancelled).toBe(true);
      expect(pulls).toBe(1); // overflow on first chunk: no further reads
    });
  }

  test("bounded JSON decoding does not drop an incomplete trailing UTF-8 character", async () => {
    const result = await parseJsonBody(new Request("http://localhost/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Uint8Array.of(0x7b, 0x7d, 0xe2),
    }));
    if (result.ok) throw new Error("parser dropped the incomplete character after the JSON object");
    expect(result.error).toBe("malformed_json");
    expect(result.response.status).toBe(400);
  });

  test("default clamps to a smaller ceiling without startup rejection", async () => {
    let handlerRuns = 0;
    const app = defineApp({
      routes: { "/echo": { POST: route({
        body: zodishSchema,
        handler: () => { handlerRuns += 1; return json(200, {}); },
      }) } },
    });
    const server = app.serve({ port: 0, maxRequestBodySize: 64, development: false });
    try {
      const url = new URL("/echo", server.url).href;
      const response = await post(url, jsonBody(200));
      expect(response.status).toBe(413);
      await response.arrayBuffer();
      expect(handlerRuns).toBe(0);
      expect((await post(url, jsonBody(64))).status).toBe(200);
      expect(handlerRuns).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("the compiled pipeline clamps by the receiving listener, per request", async () => {
    const budgets = createBudgetsContext(undefined);
    let validations = 0;
    let handlerRuns = 0;
    const descriptor = route({
      body: acceptingSchema(() => { validations += 1; }),
      handler: () => { handlerRuns += 1; return new Response(null, { status: 204 }); },
    });
    const { handler } = compileRoute("POST /echo", descriptor as never, undefined, budgets);
    const uncappedListener = {} as Bun.Server<unknown>;
    const cappedListener = {} as Bun.Server<unknown>;
    registerServerCeiling(budgets, uncappedListener, undefined);
    registerServerCeiling(budgets, cappedListener, 64);
    const send = (server: Bun.Server<unknown>) => handler(new Request("http://localhost/echo", {
      method: "POST", headers: { "content-type": "application/json" }, body: jsonBody(128),
    }), server);
    // Same compiled pipeline, two listeners: only the capped one's parser
    // budget clamps; registering it must not change the uncapped listener.
    expect((await send(uncappedListener)).status).toBe(204);
    await expectBudgetProblem(await send(cappedListener));
    expect((await send(uncappedListener)).status).toBe(204);
    expect(validations).toBe(2);
    expect(handlerRuns).toBe(2);
  });

  test("two listeners with different ceilings stay independent", async () => {
    let handlerRuns = 0;
    const app = defineApp({
      routes: { "/echo": { POST: route({
        body: zodishSchema,
        handler: () => { handlerRuns += 1; return new Response(null, { status: 204 }); },
      }) } },
    });
    const uncapped = app.serve({ port: 0, hostname: "127.0.0.1", development: false });
    let capped: ReturnType<typeof app.serve> | undefined;
    let cappedFirst: ReturnType<typeof app.serve> | undefined;
    try {
      const uncappedUrl = new URL("/echo", uncapped.url).href;
      const body = jsonBody(128);
      expect((await post(uncappedUrl, body)).status).toBe(204);
      // Failed serve (unavailable address) registers no ceiling anywhere.
      expect(() => app.serve({ port: 0, hostname: "256.256.256.256", maxRequestBodySize: 64, development: false })).toThrow();
      expect((await post(uncappedUrl, body)).status).toBe(204);
      // A second listener with a small ceiling must not change the first
      // listener's parser behavior (Dot review, PR #9 head 6d5699b).
      capped = app.serve({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 64, development: false });
      const cappedUrl = new URL("/echo", capped.url).href;
      const runsBefore = handlerRuns;
      expect((await post(cappedUrl, body)).status).toBe(413);
      expect(handlerRuns).toBe(runsBefore);
      expect((await post(uncappedUrl, body)).status).toBe(204);
      expect((await post(cappedUrl, jsonBody(64))).status).toBe(204);
      // Reverse order on a fresh app: capped first, then uncapped — the
      // capped listener keeps rejecting, the uncapped keeps accepting.
      const app2 = defineApp({
        routes: { "/echo": { POST: route({ body: zodishSchema, handler: () => new Response(null, { status: 204 }) }) } },
      });
      cappedFirst = app2.serve({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 64, development: false });
      const uncappedSecond = app2.serve({ port: 0, hostname: "127.0.0.1", development: false });
      try {
        expect((await post(new URL("/echo", uncappedSecond.url).href, body)).status).toBe(204);
        expect((await post(new URL("/echo", cappedFirst.url).href, body)).status).toBe(413);
        expect((await post(new URL("/echo", uncappedSecond.url).href, body)).status).toBe(204);
      } finally {
        uncappedSecond.stop(true);
      }
      // Same independence with every policy wrap active: none of CORS,
      // logging, telemetry, etag, compression, or secure-headers may drop
      // the receiving-server argument on its way to the pipeline.
      const wrappedApp = defineApp({
        secureHeaders: true,
        compression: true,
        etag: true,
        logging: {},
        cors: { origin: "*" },
        telemetry: { onRequestStart() {}, onRequestEnd() {} },
        routes: { "/echo": { POST: route({ body: zodishSchema, handler: () => new Response(null, { status: 204 }) }) } },
      });
      const wrappedUncapped = wrappedApp.serve({ port: 0, hostname: "127.0.0.1", development: false });
      const wrappedCapped = wrappedApp.serve({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 64, development: false });
      try {
        expect((await post(new URL("/echo", wrappedCapped.url).href, body)).status).toBe(413);
        expect((await post(new URL("/echo", wrappedUncapped.url).href, body)).status).toBe(204);
        expect((await post(new URL("/echo", wrappedCapped.url).href, body)).status).toBe(413);
      } finally {
        wrappedCapped.stop(true);
        wrappedUncapped.stop(true);
      }
    } finally {
      cappedFirst?.stop(true);
      capped?.stop(true);
      uncapped.stop(true);
    }
  });

  test("raw routes do not apply the framework body budget or pre-read the stream", async () => {
    const app = defineApp({
      routes: { "/raw": { POST: route({
        handler: async ({ request }) => json(200, { bytes: (await request.arrayBuffer()).byteLength }),
      }) } },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const bytes = DEFAULT_BODY_BUDGET_BYTES + 1;
      const response = await post(new URL("/raw", server.url).href, jsonBody(bytes));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ bytes });
    } finally {
      server.stop(true);
    }
  });

  test("raw route under an explicit transport ceiling: bare 413, handler never runs (restored regression)", async () => {
    let handlerRuns = 0;
    const app = defineApp({
      routes: { "/raw": { POST: route({
        handler: () => { handlerRuns += 1; return json(200, { ran: true }); },
      }) } },
    });
    const server = app.serve({ port: 0, maxRequestBodySize: 64, development: false });
    try {
      const url = new URL("/raw", server.url).href;
      const over = await post(url, jsonBody(200));
      expect(over.status).toBe(413);
      expect(await over.text()).toBe(""); // bare transport rejection, NOT Problem Details
      expect(handlerRuns).toBe(0);
      const ok = await post(url, jsonBody(32));
      expect(ok.status).toBe(200);
      expect(handlerRuns).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("invalid server ceiling values fail at serve() before bind (LUGAS_BODY_001)", () => {
    const app = defineApp({
      routes: { "/x": { POST: route({ body: zodishSchema, handler: () => json(200, {}) }) } },
    });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, 1e21]) {
      try {
        app.serve({ port: 0, maxRequestBodySize: bad, development: false });
        throw new Error(`serve accepted ceiling ${bad}`);
      } catch (error) {
        expect((error as { code?: string }).code).toBe("LUGAS_BODY_001");
      }
    }
  });

  test.each(["application", "route"])("explicit %s budget allows uploads above the parser default", async (scope) => {
    const budget = DEFAULT_BODY_BUDGET_BYTES + 128;
    const app = defineApp({
      ...(scope === "application" ? { bodyBudget: budget } : {}),
      routes: { "/upload": { POST: route({
        ...(scope === "route" ? { budget } : {}),
        body: form(),
        handler: ({ body }) => json(201, { bytes: body.files.file?.size }),
      }) } },
    });
    const server = app.serve({ port: 0, maxRequestBodySize: budget, development: false });
    try {
      const response = await post(new URL("/upload", server.url).href, multipartBody(budget), {
        "content-type": `multipart/form-data; boundary=${multipartBoundary}`,
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ bytes: budget - multipartOverhead });
    } finally {
      server.stop(true);
    }
  });

  test("route-level budget: oversized body gets the Lugas 413 problem; handler and schema never run", async () => {
    let ran = 0;
    const app = defineApp({
      routes: {
        "/upload": {
          POST: route({
            budget: 100,
            body: zodishSchema,
            handler: (ctx) => {
              ran += 1;
              return json(200, { got: (ctx as { body?: unknown }).body });
            },
          }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const base = new URL(server.url).origin;
      const over = await post(`${base}/upload`, JSON.stringify({ v: "x".repeat(120) }));
      expect(over.status).toBe(413);
      expect(over.headers.get("content-type")).toContain("application/problem+json");
      expect(((await over.json()) as { code: string }).code).toBe("BODY_BUDGET_EXCEEDED");
      const within = await post(`${base}/upload`, JSON.stringify({ v: "y" }));
      expect(within.status).toBe(200);
      expect(ran).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("application default budget enforced on declared-body routes; inclusive boundary", async () => {
    let handlerRuns = 0;
    const app = defineApp({
      bodyBudget: 100,
      routes: {
        "/upload": {
          POST: route({
            body: zodishSchema,
            handler: (ctx) => {
              handlerRuns += 1;
              return json(200, { got: (ctx as { body?: unknown }).body });
            },
          }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const base = new URL(server.url).origin;
      // Exactly the budget is accepted (inclusive, mirroring the M7-002 pin).
      const exact = await post(`${base}/upload`, JSON.stringify({ v: "x".repeat(100 - JSON.stringify({ v: "" }).length) }));
      expect([200, 422]).toContain(exact.status); // accepted by the budget gate (schema may accept)
      expect(exact.status).toBe(200);
      // One byte over the budget: Lugas-level rejection with Problem Details.
      const over = await post(`${base}/upload`, JSON.stringify({ v: "x".repeat(101 - JSON.stringify({ v: "" }).length) }));
      expect(over.status).toBe(413);
      expect(over.headers.get("content-type")).toContain("application/problem+json");
      const problem = (await over.json()) as { code: string; status: number };
      expect(problem.code).toBe("BODY_BUDGET_EXCEEDED");
      expect(problem.status).toBe(413);
      expect(handlerRuns).toBe(1); // only the exact-boundary request reached the handler
    } finally {
      server.stop(true);
    }
  });

  test("route override relaxes a smaller application default (still under ceiling)", async () => {
    let ran = 0;
    const app = defineApp({
      bodyBudget: 50,
      routes: {
        "/large": {
          POST: route({
            budget: 200,
            body: zodishSchema,
            handler: (ctx) => {
              ran += 1;
              return json(200, { got: (ctx as { body?: unknown }).body });
            },
          }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const base = new URL(server.url).origin;
      const mid = await post(`${base}/large`, JSON.stringify({ v: "y".repeat(120 - JSON.stringify({ v: "" }).length) }));
      expect(mid.status).toBe(200); // above the app default (50) but within the route override (200)
      expect(ran).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("dual-threshold: Lugas 413 problem observed below Bun's transport threshold; envelopes stay distinct", async () => {
    const app = defineApp({
      routes: {
        "/upload": {
          POST: route({
            budget: 1_000,
            body: zodishSchema,
            handler: () => json(200, {}),
          }),
        },
      },
    });
    const server = app.serve({ port: 0, maxRequestBodySize: 100_000, development: false });
    try {
      const base = new URL(server.url).origin;
      const body = "z".repeat(2_000); // 2kB: above the Lugas budget, far below the 100kB ceiling
      const lugas = await post(`${base}/upload`, body);
      expect(lugas.status).toBe(413);
      expect(lugas.headers.get("content-type")).toContain("application/problem+json");
      // The same body class against the transport ceiling produces the pinned bare 413.
      const raw = await fetch(`${base}/upload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "z".repeat(150_000),
      });
      expect(raw.status).toBe(413);
      expect(await raw.text()).toBe("");
    } finally {
      server.stop(true);
    }
  });

  test("streamed body without Content-Length is budgeted by consumed bytes", async () => {
    const app = defineApp({
      routes: {
        "/upload": {
          POST: route({
            budget: 50,
            body: zodishSchema,
            handler: () => json(200, {}),
          }),
        },
      },
    });
    const server = app.serve({ port: 0, development: false });
    try {
      const base = new URL(server.url).origin;
      const response = await fetch(`${base}/upload`, {
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
        body: "q".repeat(200), // bun builds a chunked body (no content-length)
      });
      expect(response.status).toBe(413);
      expect(response.headers.get("content-type")).toContain("application/problem+json");
    } finally {
      server.stop(true);
    }
  });

  test("above-ceiling configuration rejected at startup (application default and route budget)", () => {
    const rejectWith = (build: () => unknown): string => {
      try {
        build();
        return "no-throw";
      } catch (error) {
        return (error as { code?: string }).code ?? "no-code";
      }
    };
    const app = defineApp({
      bodyBudget: 10,
      routes: { "/x": { POST: route({ budget: 5, body: zodishSchema, handler: () => json(200, {}) }) } },
    });
    const outcome = rejectWith(() => app.serve({ port: 0, maxRequestBodySize: 8, development: false }));
    expect(outcome).toBe("LUGAS_BODY_003");
    const explicitRoute = defineApp({
      routes: { "/x": { POST: route({ budget: 10, body: zodishSchema, handler: () => json(200, {}) }) } },
    });
    expect(rejectWith(() => explicitRoute.serve({ port: 0, maxRequestBodySize: 8, development: false }))).toBe("LUGAS_BODY_003");
    // Invalid shapes fail at definition time.
    expect(rejectWith(() => defineApp({ bodyBudget: 0, routes: {} }))).toBe("LUGAS_BODY_001");
    expect(rejectWith(() => route({ handler: () => json(200, {}), budget: 1.5 }))).toBe("LUGAS_BODY_001");
    // Beyond the safe-integer range String(budget) is not plain decimal
    // digits (1e21 -> "1e+21"), which the Content-Length comparator relies on.
    expect(rejectWith(() => defineApp({ bodyBudget: 1e21, routes: {} }))).toBe("LUGAS_BODY_001");
    expect(rejectWith(() => route({ handler: () => json(200, {}), budget: 1e21 }))).toBe("LUGAS_BODY_001");
  });

  test("budget on a route without a declared body is rejected at startup (accepted narrower form)", () => {
    try {
      defineApp({
        routes: {
          "/raw": {
            POST: route({ budget: 100, handler: () => json(200, {}) }),
          },
        },
      });
      throw new Error("unreachable");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("LUGAS_BODY_002");
      expect((error as Error).message).toContain("/raw");
    }
  });
});
