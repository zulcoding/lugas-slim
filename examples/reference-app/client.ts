/**
 * Typed client example for the Lugas reference application.
 *
 * Uses Lugas's own `createClient` from `src/client/index` parameterized by
 * `AppContract<ReferenceApp>` — full end-to-end route, input, and response
 * typing with zero code generation.
 *
 * Usage against a running server:
 *   bun run examples/reference-app/server.ts
 *   bun run examples/reference-app/client.ts
 *
 * Override target URL via `BASE_URL` (or `PORT`), e.g.:
 *   BASE_URL=http://localhost:4000 bun run examples/reference-app/client.ts
 */
import { createClient, type ClientFetch } from "../../src/client/index";
import type { AppContract } from "../../src/index";
import type { ReferenceApp } from "./app";

export type ReferenceApi = AppContract<ReferenceApp>;

export function createReferenceClient(baseUrl: string, customFetch?: ClientFetch) {
  return createClient<ReferenceApi>(
    customFetch !== undefined ? { baseUrl, fetch: customFetch } : { baseUrl },
  );
}

export function bearerHeaders(token: string) {
  return { authorization: `Bearer ${token}` } as const;
}

export type DemoWalkthroughSummary = {
  readonly healthStatus: string;
  readonly userEmail: string;
  readonly createdNoteId: string;
  readonly updatedTitle: string;
  readonly remainingNotes: number;
};

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Client walkthrough assertion failed: ${message}`);
  }
}

/**
 * Runs a complete end-to-end typed client walkthrough against a live
 * reference-app server: health -> register -> login -> CRUD -> logout.
 */
export async function runClientDemo(
  baseUrl: string,
  customFetch?: ClientFetch,
): Promise<DemoWalkthroughSummary> {
  const api = createReferenceClient(baseUrl, customFetch);

  // 1. Check health
  const health = await api.get("/health");
  assertCondition(health.ok && health.data.status === "ok", "GET /health should return ok");

  // 2. Register a fresh demo user (unique email so repeated runs succeed)
  const email = `demo-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = "demo-password-123";
  const registered = await api.post("/auth/register", {
    body: { email, name: "Ada Lovelace", password },
  });
  assertCondition(registered.ok && registered.status === 201, "POST /auth/register should return 201");

  // 3. Log in with the newly registered credentials
  const loggedIn = await api.post("/auth/login", {
    body: { email, password },
  });
  assertCondition(loggedIn.ok && loggedIn.status === 200, "POST /auth/login should return 200");
  const auth = bearerHeaders(loggedIn.data.token);

  // 4. Verify current identity
  const me = await api.get("/auth/me", { headers: auth });
  assertCondition(me.ok && me.data.user.email === email, "GET /auth/me should return registered user");

  // 5. Create a note
  const created = await api.post("/notes", {
    headers: auth,
    body: {
      title: "First typed note",
      content: "Created through Lugas's typed client.",
      tags: ["lugas", "demo"],
    },
  });
  assertCondition(created.ok && created.status === 201, "POST /notes should return 201");
  const noteId = created.data.note.id;

  // 6. List notes with typed query filters
  const listed = await api.get("/notes", {
    headers: auth,
    query: { search: "typed", limit: 10, offset: 0 },
  });
  assertCondition(
    listed.ok && listed.data.total === 1 && listed.data.notes[0]?.id === noteId,
    "GET /notes should list created note",
  );

  // 7. Fetch single note by :id param
  const fetched = await api.get("/notes/:id", {
    headers: auth,
    params: { id: noteId },
  });
  assertCondition(fetched.ok && fetched.data.note.title === "First typed note", "GET /notes/:id should return note");

  // 8. Update note via PATCH
  const updated = await api.patch("/notes/:id", {
    headers: auth,
    params: { id: noteId },
    body: { title: "Updated typed note", archived: true },
  });
  assertCondition(
    updated.ok && updated.data.note.title === "Updated typed note" && updated.data.note.archived === true,
    "PATCH /notes/:id should update note",
  );

  // 9. Delete note
  const removed = await api.delete("/notes/:id", {
    headers: auth,
    params: { id: noteId },
  });
  assertCondition(removed.ok && removed.status === 204, "DELETE /notes/:id should return 204");

  // 10. Confirm list is empty again
  const afterDelete = await api.get("/notes", {
    headers: auth,
    query: { limit: 10, offset: 0 },
  });
  assertCondition(afterDelete.ok && afterDelete.data.total === 0, "GET /notes after delete should be empty");

  // 11. Log out and verify token is revoked
  const loggedOut = await api.post("/auth/logout", { headers: auth });
  assertCondition(loggedOut.ok && loggedOut.status === 204, "POST /auth/logout should return 204");

  const afterLogout = await api.get("/auth/me", { headers: auth });
  assertCondition(!afterLogout.ok && afterLogout.status === 401, "revoked token should fail with 401");

  return {
    healthStatus: health.data.status,
    userEmail: email,
    createdNoteId: noteId,
    updatedTitle: updated.data.note.title,
    remainingNotes: afterDelete.data.total,
  };
}

if (import.meta.main) {
  const baseUrl =
    process.env.BASE_URL ??
    (process.env.PORT ? `http://localhost:${process.env.PORT}` : "http://localhost:3000");
  const summary = await runClientDemo(baseUrl);
  console.log("Reference client walkthrough succeeded:", JSON.stringify(summary, null, 2));
}
