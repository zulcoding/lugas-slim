import { describe, expect, test } from "bun:test";
import { csrfGuard, defineApp, guard, json, parseCookies, route, websocket, websocketOriginGuard } from "../../src/index";
import type { TrustedOriginsConfig } from "../../src/index";
import { compilePipeline } from "../../src/internal/compile-pipeline";
import { createTestServer } from "../../src/testing";

const TRUSTED = "https://app.example.test";
const FOREIGN = "https://other.example.test";
const SESSION = "__Host-session=test-session";
const ENCODED_REFERER = `${TRUSTED}/account%20settings?view=full%2Ccompact`;
const auth = guard({
  name: "auth",
  handler: ({ request }) => parseCookies(request)["__Host-session"] === "test-session"
    ? { user: "test-user" }
    : json(401, { error: "unauthorized" }),
});

async function expectOriginBlocked(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  expect(await response.json()).toEqual({ title: "Forbidden", status: 403, detail: "Request origin is not allowed." });
}

const invalidConfigs: [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["primitive", "invalid"],
  ["array config", []],
  ["missing list", {}],
  ["inherited list", Object.create({ trustedOrigins: [TRUSTED] })],
  ["non-array list", { trustedOrigins: TRUSTED }],
  ["empty list", { trustedOrigins: [] }],
  ["unknown key", { trustedOrigins: [TRUSTED], bypass: undefined }],
  ["unknown non-enumerable key", Object.defineProperty({ trustedOrigins: [TRUSTED] }, "bypass", { value: undefined })],
  ["unknown symbol key", { trustedOrigins: [TRUSTED], [Symbol("bypass")]: undefined }],
  ["sparse list", { trustedOrigins: Array(1) }],
  ["non-string origin", { trustedOrigins: [12] }],
  ...["", "*", "https://*.example.test", "https://app*.example.test", "null", "malformed",
    `${TRUSTED}/`, `${TRUSTED}/path`, `${TRUSTED}?query`, `${TRUSTED}#hash`,
    `${TRUSTED}:443`, ` ${TRUSTED}`, "HTTPS://APP.EXAMPLE.TEST", "https://user:secret@app.example.test",
    "ftp://app.example.test", `blob:${TRUSTED}`,
  ].map((entry): [string, unknown] => [`origin ${JSON.stringify(entry)}`, { trustedOrigins: [entry] }]),
  ["duplicate", { trustedOrigins: [TRUSTED, TRUSTED] }],
];

for (const factory of [csrfGuard, websocketOriginGuard]) {
  describe(`${factory.name}() config`, () => {
    test.each(invalidConfigs)("rejects %s", (_label, config) => {
      expect(() => factory(config as TrustedOriginsConfig)).toThrow(expect.objectContaining({ code: "LUGAS_ORIGIN_001" }));
    });

    test("accepts a frozen list with exact HTTP(S) origins, including a non-default port", () => {
      expect(() => factory({ trustedOrigins: Object.freeze([TRUSTED, "http://localhost:3000"]) })).not.toThrow();
    });
  });
}

test("csrfGuard passes safe methods and checks other methods, even if not routable", async () => {
  const csrf = csrfGuard({ trustedOrigins: [TRUSTED] });
  for (const method of ["GET", "HEAD", "OPTIONS", "TRACE"]) {
    const request = new Request(TRUSTED, { method, headers: { origin: FOREIGN } });
    expect(csrf.handler({ request, services: undefined })).toEqual({});
  }
  const request = new Request(TRUSTED, { method: "PROPFIND" });
  const result = csrf.handler({ request, services: undefined });
  expect(result).toBeInstanceOf(Response);
  if (result instanceof Response) await expectOriginBlocked(result);
});

const refererCases: [string, string, boolean][] = [
  ["userinfo", "https://user:secret@app.example.test/account", false],
  ["backslash", `${TRUSTED}/account\\settings`, false],
  ["raw space", `${TRUSTED}/account settings`, false],
  ["embedded tab", `${TRUSTED}/ac\tcount`, false],
  ["fragment", `${TRUSTED}/account#settings`, false],
  ["combined values", `${TRUSTED}/account, ${FOREIGN}/account`, false],
  ["combined values without whitespace", `${TRUSTED}/account,${FOREIGN}/account`, false],
  ["uppercase host", "https://APP.EXAMPLE.TEST/account", false],
  ["uppercase scheme", "HTTPS://app.example.test/account", false],
  ["explicit default port", `${TRUSTED}:443/account`, false],
  ["bare origin", TRUSTED, true],
  ["query without path", `${TRUSTED}?view=full`, true],
  ["path and query with percent-encoding", ENCODED_REFERER, true],
];

test.each(refererCases)("csrfGuard Referer fallback: %s", async (_label, referer, allowed) => {
  let writes = 0;
  const csrf = csrfGuard({ trustedOrigins: [TRUSTED] });
  const write = route({ before: [csrf, auth], handler: () => json(200, { writes: ++writes }) });
  const handle = compilePipeline("POST /account", write as never, undefined);
  const request = new Request(`${TRUSTED}/account`, { method: "POST", headers: { cookie: SESSION, referer } });
  expect(request.headers.get("referer")).toBe(referer);

  const response = await handle(request);
  if (allowed) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ writes: 1 });
  } else {
    await expectOriginBlocked(response);
  }
  expect(writes).toBe(allowed ? 1 : 0);
});

for (const [factory, method] of [[csrfGuard, "POST"], [websocketOriginGuard, "GET"]] as const) {
  test(`${factory.name} rejects separately appended Origin fields`, async () => {
    const headers = new Headers({ cookie: SESSION, referer: ENCODED_REFERER });
    headers.append("Origin", TRUSTED);
    headers.append("origin", TRUSTED);
    const request = new Request(TRUSTED, { method, headers });
    expect(request.headers.get("origin")).toBe(`${TRUSTED}, ${TRUSTED}`);

    let calls = 0;
    const checkOrigin = factory({ trustedOrigins: [TRUSTED] });
    const protectedRoute = route({ before: [checkOrigin], handler: () => json(200, { calls: ++calls }) });
    const handle = compilePipeline(`${method} /`, protectedRoute, undefined);
    await expectOriginBlocked(await handle(request));
    expect(calls).toBe(0);
  });
}

test("csrfGuard protects unsafe handlers, snapshots the policy, and does not authenticate", async () => {
  const trustedOrigins = [TRUSTED];
  const csrf = csrfGuard({ trustedOrigins });
  expect(csrf.name).toBe("csrf");
  trustedOrigins[0] = FOREIGN;

  let writes = 0;
  const write = route({ before: [csrf, auth], handler: () => json(200, { writes: ++writes }) });
  const app = defineApp({
    routes: {
      "/account": {
        GET: route({ before: [csrf], handler: () => json(200, { writes }) }),
        POST: write,
        PATCH: write,
      },
    },
  });
  const server = createTestServer(app);
  try {
    expect((await server.fetch("/account")).status).toBe(200);
    expect(writes).toBe(0);

    const cases: { method?: "PATCH"; headers: Record<string, string>; allowed?: true }[] = [
      { headers: { origin: TRUSTED }, allowed: true },
      { headers: { origin: FOREIGN } },
      { headers: { origin: "http://app.example.test" } },
      { headers: { origin: `${TRUSTED}:8443` } },
      { headers: {} },
      { headers: { origin: "malformed", referer: `${TRUSTED}/account` } },
      { headers: { origin: "null" } },
      { headers: { origin: "", referer: `${TRUSTED}/account` } },
      { headers: { origin: `${TRUSTED}/` } },
      { headers: { origin: `${TRUSTED}, ${TRUSTED}` } },
      { headers: { origin: FOREIGN, referer: `${TRUSTED}/account` } },
      { headers: { referer: ENCODED_REFERER }, allowed: true },
      { headers: { referer: `${FOREIGN}/account` } },
      { headers: { referer: "/account" } },
      { headers: { referer: `blob:${TRUSTED}/token` } },
      { method: "PATCH", headers: {} },
      { method: "PATCH", headers: { origin: TRUSTED }, allowed: true },
    ];
    let expectedWrites = 0;
    for (const { method = "POST", headers, allowed } of cases) {
      const response = await server.fetch("/account", { method, headers: { cookie: SESSION, ...headers } });
      if (allowed) {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ writes: ++expectedWrites });
      } else {
        await expectOriginBlocked(response);
      }
      expect(writes).toBe(expectedWrites);
    }

    const unauthenticated = await server.fetch("/account", { method: "POST", headers: { origin: TRUSTED } });
    expect(unauthenticated.status).toBe(401);
    expect(writes).toBe(expectedWrites);
  } finally {
    await server.stop();
  }
});

test("websocketOriginGuard rejects before the upgrade and permits a trusted, authenticated socket", async () => {
  const trustedOrigins = [TRUSTED];
  const checkOrigin = websocketOriginGuard({ trustedOrigins });
  expect(checkOrigin.name).toBe("websocket-origin");
  trustedOrigins[0] = FOREIGN;

  let authCalls = 0;
  const countedAuth = guard({
    name: auth.name,
    handler: (context) => {
      authCalls++;
      return auth.handler(context);
    },
  });
  let opened = 0;
  let messages = 0;
  const socketRoute = (originFirst: boolean) => websocket({
    before: originFirst ? [checkOrigin, countedAuth] : [countedAuth, checkOrigin],
    open: () => { opened++; },
    message: (socket, message, { user }) => {
      messages++;
      socket.send(`${user}: ${message}`);
    },
  });
  const app = defineApp({
    routes: {
      "/ws": { GET: socketRoute(true) },
      "/ws-auth-first": { GET: socketRoute(false) },
    },
  });
  const server = createTestServer(app);
  const handshake = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  try {
    const bothInvalid = { ...handshake, origin: FOREIGN, cookie: "__Host-session=invalid" };
    await expectOriginBlocked(await server.fetch("/ws", { headers: bothInvalid }));
    expect(authCalls).toBe(0);
    expect(opened).toBe(0);
    expect(messages).toBe(0);

    const authRejected = await server.fetch("/ws-auth-first", { headers: bothInvalid });
    expect(authRejected.status).toBe(401);
    expect(authCalls).toBe(1);
    expect(opened).toBe(0);
    expect(messages).toBe(0);

    const rejected: Record<string, string>[] = [
      { origin: FOREIGN }, { origin: "malformed" }, { origin: "null" },
      { origin: `${TRUSTED}, ${TRUSTED}` }, {}, { referer: `${TRUSTED}/ws` },
    ];
    for (const headers of rejected) {
      await expectOriginBlocked(await server.fetch("/ws", { headers: { ...handshake, cookie: SESSION, ...headers } }));
      expect(opened).toBe(0);
      expect(messages).toBe(0);
    }
    const unauthenticated = await server.fetch("/ws", { headers: { ...handshake, origin: TRUSTED } });
    expect(unauthenticated.status).toBe(401);
    expect(opened).toBe(0);
    expect(messages).toBe(0);

    const url = new URL("/ws", server.url);
    url.protocol = "ws:";
    const foreignSocket = new WebSocket(url, { headers: { origin: FOREIGN, cookie: SESSION } as never });
    const rejection = Promise.withResolvers<void>();
    const rejectionTimer = setTimeout(() => rejection.reject(new Error("WebSocket rejection timed out")), 3000);
    foreignSocket.onopen = () => rejection.reject(new Error("WebSocket opened with a foreign Origin"));
    foreignSocket.onerror = () => rejection.resolve();
    foreignSocket.onclose = () => rejection.resolve();
    try {
      await rejection.promise;
      expect(opened).toBe(0);
      expect(messages).toBe(0);
    } finally {
      clearTimeout(rejectionTimer);
      foreignSocket.close();
    }

    const socket = new WebSocket(url, { headers: { origin: TRUSTED, cookie: SESSION } as never });
    const echo = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => echo.reject(new Error("WebSocket echo timed out")), 3000);
    socket.onopen = () => socket.send("hello");
    socket.onmessage = (event) => echo.resolve(event.data);
    socket.onerror = () => echo.reject(new Error("WebSocket error before echo"));
    socket.onclose = (event) => echo.reject(new Error(`WebSocket closed before echo: ${event.code}`));
    try {
      expect(await echo.promise).toBe("test-user: hello");
      expect(opened).toBe(1);
      expect(messages).toBe(1);
    } finally {
      clearTimeout(timer);
      socket.close();
    }
  } finally {
    await server.stop();
  }
});
