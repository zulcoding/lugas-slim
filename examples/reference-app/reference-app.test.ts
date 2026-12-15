import { afterEach, describe, expect, test } from "bun:test";
import { createTestServer, type TestServer } from "../../src/testing/index";
import { createReferenceApp, type ReferenceApp } from "./app";
import { bearerHeaders, createReferenceClient, runClientDemo, type ReferenceApi } from "./client";
import { createReferenceStore, hashPassword, verifyPassword } from "./store";
import type { LugasClient } from "../../src/client/index";

type RefTestServer = TestServer<LugasClient<ReferenceApi>>;

const activeServers: RefTestServer[] = [];

function startApp(options?: Parameters<typeof createReferenceApp>[0]): RefTestServer {
  const app: ReferenceApp = createReferenceApp(options);
  const server = createTestServer(app);
  activeServers.push(server);
  return server;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
});

describe("reference-app store & crypto unit tests", () => {
  test("hashPassword produces salted scrypt digests that verify cleanly", () => {
    const first = hashPassword("correct-horse-battery-staple");
    const second = hashPassword("correct-horse-battery-staple");

    expect(first.saltHex).not.toBe(second.saltHex);
    expect(first.hashHex).not.toBe(second.hashHex);
    expect(verifyPassword("correct-horse-battery-staple", first.saltHex, first.hashHex)).toBe(true);
    expect(verifyPassword("wrong-password", first.saltHex, first.hashHex)).toBe(false);
  });

  test("store expires bearer tokens after sessionTtlMs and supports revocation", () => {
    let clock = 1_000_000;
    const store = createReferenceStore({ sessionTtlMs: 5_000, now: () => clock });
    const reg = store.register({ email: "ada@example.com", name: "Ada", password: "password-123" });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    expect(store.authenticate(reg.token)?.email).toBe("ada@example.com");

    clock += 6_000;
    expect(store.authenticate(reg.token)).toBeNull();

    const relogin = store.login({ email: "ada@example.com", password: "password-123" });
    expect(relogin.ok).toBe(true);
    if (!relogin.ok) return;

    expect(store.revokeToken(relogin.token)).toBe(true);
    expect(store.authenticate(relogin.token)).toBeNull();
  });

  test("store enforces per-user note ownership on read, update, and delete", () => {
    const store = createReferenceStore();
    const alice = store.register({ email: "alice@example.com", name: "Alice", password: "password-123" });
    const bob = store.register({ email: "bob@example.com", name: "Bob", password: "password-123" });
    expect(alice.ok && bob.ok).toBe(true);
    if (!alice.ok || !bob.ok) return;

    const note = store.createNote(alice.user.id, { title: "Private", content: "Secret", tags: ["work"] });
    expect(store.getNote(alice.user.id, note.id)?.title).toBe("Private");
    expect(store.getNote(bob.user.id, note.id)).toBeNull();
    expect(store.updateNote(bob.user.id, note.id, { title: "Hijacked" })).toBeNull();
    expect(store.deleteNote(bob.user.id, note.id)).toBe(false);
    expect(store.listNotes(bob.user.id, { limit: 20, offset: 0 }).total).toBe(0);
  });
});

describe("GET / and GET /health", () => {
  test("GET / returns 200 JSON overview with discovery links", async () => {
    const server = startApp();
    const res = await server.client.get("/");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.status).toBe(200);
      expect(res.data.status).toBe("ok");
      expect(res.data.links.health).toBe("/health");
      expect(res.data.links.openapi).toBe("/openapi.json");
      expect(res.data.links.docs).toBe("/docs");
    }
  });

  test("GET /preview returns 200 HTML landing; GET / stays typed JSON", async () => {
    const server = startApp();
    const res = await server.fetch("/preview");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    const html = await res.text();
    expect(html).toContain("/docs");
    expect(html).toContain("/openapi.json");
    expect(html).toContain("/health");
    const root = await server.fetch("/");
    expect(root.headers.get("content-type")).toContain("application/json");
    expect(root.headers.get("x-frame-options")).toBe("deny");
  });

  test("returns 200 JSON with status ok and security headers", async () => {
    const server = startApp();

    const typed = await server.client.get("/health");
    expect(typed.ok).toBe(true);
    if (typed.ok) {
      expect(typed.status).toBe(200);
      expect(typed.data.status).toBe("ok");
      expect(typed.data.service).toBe("lugas-reference-app");
      expect(typeof typed.data.uptimeMs).toBe("number");
    }

    const raw = await server.fetch("/health");
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toContain("application/json");
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("Auth endpoints (/auth/register, /auth/login, /auth/me, /auth/logout)", () => {
  test("registers a user, hides password hashes, and authenticates /auth/me", async () => {
    const server = startApp();
    const reg = await server.client.post("/auth/register", {
      body: { email: "Ada@Example.com", name: "Ada Lovelace", password: "super-secret-password" },
    });

    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    expect(reg.status).toBe(201);
    expect(reg.data.tokenType).toBe("Bearer");
    expect(reg.data.token.length).toBeGreaterThan(20);
    expect(reg.data.user.email).toBe("ada@example.com");
    expect(reg.data.user.name).toBe("Ada Lovelace");
    expect("passwordHash" in reg.data.user).toBe(false);
    expect("passwordHashHex" in reg.data.user).toBe(false);
    expect("passwordSalt" in reg.data.user).toBe(false);

    const me = await server.client.get("/auth/me", { headers: bearerHeaders(reg.data.token) });
    expect(me.ok).toBe(true);
    if (me.ok) {
      expect(me.data.user.id).toBe(reg.data.user.id);
      expect(me.data.user.email).toBe("ada@example.com");
    }
  });

  test("rejects duplicate email registration (case-insensitive) with 409 Problem Details", async () => {
    const server = startApp();
    const first = await server.client.post("/auth/register", {
      body: { email: "ada@example.com", name: "Ada", password: "password-123" },
    });
    expect(first.ok).toBe(true);

    const dup = await server.fetch("/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ADA@example.com", name: "Ada Two", password: "password-456" }),
    });
    expect(dup.status).toBe(409);
    expect(dup.headers.get("content-type")).toContain("application/problem+json");
    const body = (await dup.json()) as Record<string, unknown>;
    expect(body.status).toBe(409);
    expect(body.code).toBe("EMAIL_TAKEN");
  });

  test("login succeeds with valid credentials and fails with 401 for wrong password or unknown user", async () => {
    const server = startApp();
    await server.client.post("/auth/register", {
      body: { email: "grace@example.com", name: "Grace", password: "correct-password" },
    });

    const okLogin = await server.client.post("/auth/login", {
      body: { email: "grace@example.com", password: "correct-password" },
    });
    expect(okLogin.ok).toBe(true);
    if (okLogin.ok) {
      expect(okLogin.status).toBe(200);
      expect(okLogin.data.user.email).toBe("grace@example.com");
      expect(okLogin.data.token.length).toBeGreaterThan(20);
    }

    const wrongPw = await server.fetch("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "grace@example.com", password: "wrong-password" }),
    });
    const unknownUser = await server.fetch("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
    });

    expect(wrongPw.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    const wrongPwJson = (await wrongPw.json()) as Record<string, unknown>;
    const unknownUserJson = (await unknownUser.json()) as Record<string, unknown>;
    expect(wrongPwJson.code).toBe("UNAUTHORIZED");
    expect(unknownUserJson.code).toBe("UNAUTHORIZED");
    // Identical detail avoids user-enumeration leaks.
    expect(wrongPwJson.detail).toBe(unknownUserJson.detail);
  });

  test("logout revokes the bearer token so subsequent requests receive 401", async () => {
    const server = startApp();
    const reg = await server.client.post("/auth/register", {
      body: { email: "linus@example.com", name: "Linus", password: "password-123" },
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const auth = bearerHeaders(reg.data.token);
    const logout = await server.client.post("/auth/logout", { headers: auth });
    expect(logout.ok).toBe(true);
    if (logout.ok) {
      expect(logout.status).toBe(204);
    }

    const after = await server.client.get("/auth/me", { headers: auth });
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.status).toBe(401);
    }
  });

  test("rejects invalid register and login payloads with 422 Problem Details", async () => {
    const server = startApp();

    const badRegister = await server.fetch("/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", name: "", password: "short" }),
    });
    expect(badRegister.status).toBe(422);
    expect(badRegister.headers.get("content-type")).toContain("application/problem+json");

    const badLogin = await server.fetch("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", password: "" }),
    });
    expect(badLogin.status).toBe(422);
    expect(badLogin.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("Per-user Notes CRUD, isolation, validation, and auth protection", () => {
  test("full CRUD lifecycle with query filtering and pagination", async () => {
    const server = startApp();
    const reg = await server.client.post("/auth/register", {
      body: { email: "crud@example.com", name: "Crud User", password: "password-123" },
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    const auth = bearerHeaders(reg.data.token);

    // Create two notes
    const first = await server.client.post("/notes", {
      headers: auth,
      body: { title: "Roadmap", content: "Ship reference app", tags: ["lugas", "m1"] },
    });
    expect(first.ok && first.status === 201).toBe(true);
    if (!first.ok) return;

    const second = await server.client.post("/notes", {
      headers: auth,
      body: { title: "Groceries", content: "Coffee beans", tags: ["home"] },
    });
    expect(second.ok && second.status === 201).toBe(true);
    if (!second.ok) return;

    // List all
    const all = await server.client.get("/notes", {
      headers: auth,
      query: { limit: 20, offset: 0 },
    });
    expect(all.ok).toBe(true);
    if (all.ok) {
      expect(all.data.total).toBe(2);
      expect(all.data.notes.length).toBe(2);
    }

    // Search filter
    const searched = await server.client.get("/notes", {
      headers: auth,
      query: { search: "coffee", limit: 10, offset: 0 },
    });
    expect(searched.ok).toBe(true);
    if (searched.ok) {
      expect(searched.data.total).toBe(1);
      expect(searched.data.notes[0]?.id).toBe(second.data.note.id);
    }

    // Get by id
    const fetched = await server.client.get("/notes/:id", {
      headers: auth,
      params: { id: first.data.note.id },
    });
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.data.note.title).toBe("Roadmap");
      expect(fetched.data.note.tags).toEqual(["lugas", "m1"]);
    }

    // Patch update (archive + title)
    const patched = await server.client.patch("/notes/:id", {
      headers: auth,
      params: { id: first.data.note.id },
      body: { title: "Roadmap v2", archived: true },
    });
    expect(patched.ok).toBe(true);
    if (patched.ok) {
      expect(patched.data.note.title).toBe("Roadmap v2");
      expect(patched.data.note.archived).toBe(true);
      expect(patched.data.note.content).toBe("Ship reference app");
    }

    // Filter archived=true
    const archivedOnly = await server.client.get("/notes", {
      headers: auth,
      query: { archived: "true", limit: 10, offset: 0 },
    });
    expect(archivedOnly.ok).toBe(true);
    if (archivedOnly.ok) {
      expect(archivedOnly.data.total).toBe(1);
      expect(archivedOnly.data.notes[0]?.id).toBe(first.data.note.id);
    }

    // Delete note and confirm 404 afterwards
    const deleted = await server.client.delete("/notes/:id", {
      headers: auth,
      params: { id: first.data.note.id },
    });
    expect(deleted.ok && deleted.status === 204).toBe(true);

    const missing = await server.client.get("/notes/:id", {
      headers: auth,
      params: { id: first.data.note.id },
    });
    expect(!missing.ok && missing.status === 404).toBe(true);
  });

  test("notes are strictly isolated per user", async () => {
    const server = startApp();
    const aliceReg = await server.client.post("/auth/register", {
      body: { email: "alice@example.com", name: "Alice", password: "password-123" },
    });
    const bobReg = await server.client.post("/auth/register", {
      body: { email: "bob@example.com", name: "Bob", password: "password-123" },
    });
    expect(aliceReg.ok && bobReg.ok).toBe(true);
    if (!aliceReg.ok || !bobReg.ok) return;

    const aliceAuth = bearerHeaders(aliceReg.data.token);
    const bobAuth = bearerHeaders(bobReg.data.token);

    const created = await server.client.post("/notes", {
      headers: aliceAuth,
      body: { title: "Alice secret", content: "Only for Alice" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const aliceNoteId = created.data.note.id;

    const bobList = await server.client.get("/notes", { headers: bobAuth, query: {} });
    expect(bobList.ok && bobList.data.total === 0).toBe(true);

    const bobGet = await server.client.get("/notes/:id", {
      headers: bobAuth,
      params: { id: aliceNoteId },
    });
    expect(!bobGet.ok && bobGet.status === 404).toBe(true);

    const bobPatch = await server.client.patch("/notes/:id", {
      headers: bobAuth,
      params: { id: aliceNoteId },
      body: { title: "Tampered" },
    });
    expect(!bobPatch.ok && bobPatch.status === 404).toBe(true);

    const bobDelete = await server.client.delete("/notes/:id", {
      headers: bobAuth,
      params: { id: aliceNoteId },
    });
    expect(!bobDelete.ok && bobDelete.status === 404).toBe(true);

    // Alice's note remains intact
    const aliceGet = await server.client.get("/notes/:id", {
      headers: aliceAuth,
      params: { id: aliceNoteId },
    });
    expect(aliceGet.ok && aliceGet.data.note.title === "Alice secret").toBe(true);
  });

  test("all protected endpoints reject missing, malformed, and unknown tokens with 401 Problem Details", async () => {
    const server = startApp();
    const fakeNoteId = `note_${crypto.randomUUID()}`;

    const unauthenticatedChecks = [
      server.fetch("/auth/me"),
      server.fetch("/auth/logout", { method: "POST" }),
      server.fetch("/notes"),
      server.fetch("/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Blocked" }),
      }),
      server.fetch(`/notes/${fakeNoteId}`),
      server.fetch(`/notes/${fakeNoteId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Blocked" }),
      }),
      server.fetch(`/notes/${fakeNoteId}`, { method: "DELETE" }),
      server.fetch("/notes", { headers: { authorization: "Basic dXNlcjpwYXNz" } }),
      server.fetch("/notes", { headers: { authorization: "Bearer definitely-not-a-valid-token" } }),
    ];

    const responses = await Promise.all(unauthenticatedChecks);
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.status).toBe(401);
      expect(body.code).toBe("UNAUTHORIZED");
    }
  });

  test("validation rejects malformed JSON (400), non-JSON media type (415), and invalid inputs (422)", async () => {
    const server = startApp();
    const reg = await server.client.post("/auth/register", {
      body: { email: "val@example.com", name: "Validator", password: "password-123" },
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    const authHeader = `Bearer ${reg.data.token}`;

    const created = await server.client.post("/notes", {
      headers: { authorization: authHeader },
      body: { title: "Valid note" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const noteId = created.data.note.id;

    // 400 malformed JSON
    const malformed = await server.fetch("/notes", {
      method: "POST",
      headers: { authorization: authHeader, "content-type": "application/json" },
      body: "{bad-json",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("content-type")).toContain("application/problem+json");

    // 415 wrong content-type
    const wrongType = await server.fetch("/notes", {
      method: "POST",
      headers: { authorization: authHeader, "content-type": "text/plain" },
      body: "title=hello",
    });
    expect(wrongType.status).toBe(415);
    expect(wrongType.headers.get("content-type")).toContain("application/problem+json");

    // 422 empty title on create
    const emptyTitle = await server.fetch("/notes", {
      method: "POST",
      headers: { authorization: authHeader, "content-type": "application/json" },
      body: JSON.stringify({ title: "   " }),
    });
    expect(emptyTitle.status).toBe(422);
    expect(emptyTitle.headers.get("content-type")).toContain("application/problem+json");

    // 422 empty PATCH body (refine failure)
    const emptyPatch = await server.fetch(`/notes/${noteId}`, {
      method: "PATCH",
      headers: { authorization: authHeader, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyPatch.status).toBe(422);
    expect(emptyPatch.headers.get("content-type")).toContain("application/problem+json");

    // 422 invalid query limit
    const badQuery = await server.fetch("/notes?limit=999", {
      headers: { authorization: authHeader },
    });
    expect(badQuery.status).toBe(422);
    expect(badQuery.headers.get("content-type")).toContain("application/problem+json");

    // 422 invalid note :id format
    const badParam = await server.fetch("/notes/not-a-valid-id", {
      headers: { authorization: authHeader },
    });
    expect(badParam.status).toBe(422);
    expect(badParam.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("OpenAPI document and consistent error handling", () => {
  test("GET /openapi.json serves an OpenAPI 3.1 document describing all routes", async () => {
    const server = startApp();
    const res = await server.fetch("/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const doc = (await res.json()) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, unknown>>;
      components?: { schemas?: Record<string, unknown> };
    };

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.title).toBe("Lugas Reference Notes API");
    expect(doc.info.version).toBe("1.0.0");

    expect(doc.paths["/health"]?.get).toBeDefined();
    expect(doc.paths["/auth/register"]?.post).toBeDefined();
    expect(doc.paths["/auth/login"]?.post).toBeDefined();
    expect(doc.paths["/auth/me"]?.get).toBeDefined();
    expect(doc.paths["/auth/logout"]?.post).toBeDefined();
    expect(doc.paths["/notes"]?.get).toBeDefined();
    expect(doc.paths["/notes"]?.post).toBeDefined();
    expect(doc.paths["/notes/{id}"]?.get).toBeDefined();
    expect(doc.paths["/notes/{id}"]?.patch).toBeDefined();
    expect(doc.paths["/notes/{id}"]?.delete).toBeDefined();
    expect(doc.components?.schemas?.ProblemDetails).toBeDefined();

    // Scalar UI shell is also served at /docs
    const docsRes = await server.fetch("/docs");
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
  });

  test("unknown routes return consistent 404 Problem Details JSON", async () => {
    const server = startApp();
    const res = await server.fetch("/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe(404);
    expect(body.code).toBe("NOT_FOUND");
    expect(body.title).toBe("Not Found");
  });
});

describe("Typed client example (client.ts)", () => {
  test("runClientDemo completes the full typed end-to-end walkthrough", async () => {
    const server = startApp();
    const summary = await runClientDemo(server.url);
    expect(summary.healthStatus).toBe("ok");
    expect(summary.userEmail).toContain("@example.com");
    expect(summary.createdNoteId.startsWith("note_")).toBe(true);
    expect(summary.updatedTitle).toBe("Updated typed note");
    expect(summary.remainingNotes).toBe(0);
  });

  test("createReferenceClient returns typed failure outcomes without throwing on 401/404", async () => {
    const server = startApp();
    const client = createReferenceClient(server.url);

    const unauthorized = await client.get("/auth/me", { headers: {} });
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) {
      expect(unauthorized.status).toBe(401);
    }
  });
});
