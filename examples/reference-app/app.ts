/**
 * Realistic Lugas reference application (Task #458).
 *
 * Composes Lugas's public framework API from `src/`:
 * - `defineApp` + `defineModule` + `bindServices` for explicit structure
 * - Standard Schema v1 validation (Zod) across params, query, headers, and body
 * - Named bearer-token auth guard with typed context enrichment
 * - Per-user scoped Notes CRUD
 * - Built-in OpenAPI 3.1 generation (`GET /openapi.json`) + Scalar UI (`GET /docs`)
 * - Consistent RFC 9457 Problem Details JSON error responses
 *
 * DEMO ONLY: Authentication and storage are strictly in-memory.
 */
import {
  bindServices,
  defineApp,
  defineModule,
  empty,
  json,
  problem,
} from "../../src/index";
import {
  authHeadersSchema,
  createNoteBodySchema,
  listNotesQuerySchema,
  loginBodySchema,
  noteIdParamsSchema,
  registerBodySchema,
  updateNoteBodySchema,
} from "./schemas";
import { createReferenceStore, type ReferenceStore, type ReferenceStoreOptions } from "./store";

export type ReferenceServices = {
  readonly store: ReferenceStore;
  readonly startedAtMs: number;
  readonly now: () => number;
};

const { route, guard } = bindServices<ReferenceServices>();

function extractBearerToken(headerValue: string | null): string | null {
  if (headerValue === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match?.[1] ?? null;
}

function unauthorizedProblem(detail: string) {
  return problem(401, {
    type: "urn:lugas:reference:unauthorized",
    title: "Unauthorized",
    status: 401,
    detail,
    code: "UNAUTHORIZED",
  });
}

function notFoundProblem(detail: string) {
  return problem(404, {
    type: "urn:lugas:reference:not-found",
    title: "Not Found",
    status: 404,
    detail,
    code: "NOT_FOUND",
  });
}

/**
 * Bearer-token authentication guard.
 * Short-circuits with RFC 9457 401 Problem Details on missing/invalid tokens,
 * or enriches the handler context with `{ user, token }`.
 */
const requireAuth = guard({
  name: "requireAuth",
  handler: (ctx) => {
    const token = extractBearerToken(ctx.request.headers.get("authorization"));
    if (token === null) {
      return unauthorizedProblem("Missing or malformed Authorization Bearer token.");
    }
    const user = ctx.services.store.authenticate(token);
    if (user === null) {
      return unauthorizedProblem("Invalid or expired Bearer token.");
    }
    return { user, token };
  },
});

const authModule = defineModule({
  name: "auth",
  routes: {
    "/auth/register": {
      POST: route({
        openapi: {
          operationId: "registerUser",
          summary: "Register a new demo user account",
          tags: ["Auth"],
          responses: {
            201: { description: "User registered and bearer token issued" },
            409: { description: "Email is already registered" },
            422: { description: "Request validation failed" },
          },
        },
        body: registerBodySchema,
        handler: (ctx) => {
          const outcome = ctx.services.store.register(ctx.body);
          if (!outcome.ok) {
            return problem(409, {
              type: "urn:lugas:reference:email-taken",
              title: "Conflict",
              status: 409,
              detail: "An account with this email address already exists.",
              code: "EMAIL_TAKEN",
            });
          }
          return json(201, {
            user: outcome.user,
            token: outcome.token,
            tokenType: "Bearer" as const,
          });
        },
      }),
    },
    "/auth/login": {
      POST: route({
        openapi: {
          operationId: "loginUser",
          summary: "Authenticate with email and password",
          tags: ["Auth"],
          responses: {
            200: { description: "Authenticated and bearer token issued" },
            401: { description: "Invalid email or password" },
            422: { description: "Request validation failed" },
          },
        },
        body: loginBodySchema,
        handler: (ctx) => {
          const outcome = ctx.services.store.login(ctx.body);
          if (!outcome.ok) {
            return unauthorizedProblem("Invalid email or password.");
          }
          return json(200, {
            user: outcome.user,
            token: outcome.token,
            tokenType: "Bearer" as const,
          });
        },
      }),
    },
    "/auth/me": {
      GET: route({
        openapi: {
          operationId: "getCurrentUser",
          summary: "Return the authenticated user profile",
          tags: ["Auth"],
          responses: {
            200: { description: "Current user profile" },
            401: { description: "Authentication required" },
          },
        },
        headers: authHeadersSchema,
        before: [requireAuth],
        handler: (ctx) => json(200, { user: ctx.user }),
      }),
    },
    "/auth/logout": {
      POST: route({
        openapi: {
          operationId: "logoutUser",
          summary: "Revoke the current bearer token",
          tags: ["Auth"],
          responses: {
            204: { description: "Session revoked" },
            401: { description: "Authentication required" },
          },
        },
        headers: authHeadersSchema,
        before: [requireAuth],
        handler: (ctx) => {
          ctx.services.store.revokeToken(ctx.token);
          return empty(204);
        },
      }),
    },
  },
});

const notesModule = defineModule({
  name: "notes",
  routes: {
    "/notes": {
      GET: route({
        openapi: {
          operationId: "listNotes",
          summary: "List notes belonging to the authenticated user",
          tags: ["Notes"],
          responses: {
            200: { description: "Paginated list of user notes" },
            401: { description: "Authentication required" },
            422: { description: "Invalid query parameters" },
          },
        },
        headers: authHeadersSchema,
        query: listNotesQuerySchema,
        before: [requireAuth],
        handler: (ctx) => {
          const result = ctx.services.store.listNotes(ctx.user.id, {
            search: ctx.query.search,
            archived: ctx.query.archived,
            limit: ctx.query.limit,
            offset: ctx.query.offset,
          });
          return json(200, {
            notes: result.notes,
            total: result.total,
            limit: ctx.query.limit,
            offset: ctx.query.offset,
          });
        },
      }),
      POST: route({
        openapi: {
          operationId: "createNote",
          summary: "Create a new note for the authenticated user",
          tags: ["Notes"],
          responses: {
            201: { description: "Note created" },
            401: { description: "Authentication required" },
            422: { description: "Request validation failed" },
          },
        },
        headers: authHeadersSchema,
        body: createNoteBodySchema,
        before: [requireAuth],
        handler: (ctx) => {
          const note = ctx.services.store.createNote(ctx.user.id, ctx.body);
          return json(201, { note });
        },
      }),
    },
    "/notes/:id": {
      GET: route({
        openapi: {
          operationId: "getNote",
          summary: "Get a single note owned by the authenticated user",
          tags: ["Notes"],
          responses: {
            200: { description: "Note details" },
            401: { description: "Authentication required" },
            404: { description: "Note not found" },
            422: { description: "Invalid note identifier" },
          },
        },
        headers: authHeadersSchema,
        params: noteIdParamsSchema,
        before: [requireAuth],
        handler: (ctx) => {
          const note = ctx.services.store.getNote(ctx.user.id, ctx.params.id);
          if (note === null) {
            return notFoundProblem("Note not found.");
          }
          return json(200, { note });
        },
      }),
      PATCH: route({
        openapi: {
          operationId: "updateNote",
          summary: "Update a note owned by the authenticated user",
          tags: ["Notes"],
          responses: {
            200: { description: "Note updated" },
            401: { description: "Authentication required" },
            404: { description: "Note not found" },
            422: { description: "Request validation failed" },
          },
        },
        headers: authHeadersSchema,
        params: noteIdParamsSchema,
        body: updateNoteBodySchema,
        before: [requireAuth],
        handler: (ctx) => {
          const note = ctx.services.store.updateNote(ctx.user.id, ctx.params.id, ctx.body);
          if (note === null) {
            return notFoundProblem("Note not found.");
          }
          return json(200, { note });
        },
      }),
      DELETE: route({
        openapi: {
          operationId: "deleteNote",
          summary: "Delete a note owned by the authenticated user",
          tags: ["Notes"],
          responses: {
            204: { description: "Note deleted" },
            401: { description: "Authentication required" },
            404: { description: "Note not found" },
            422: { description: "Invalid note identifier" },
          },
        },
        headers: authHeadersSchema,
        params: noteIdParamsSchema,
        before: [requireAuth],
        handler: (ctx) => {
          const deleted = ctx.services.store.deleteNote(ctx.user.id, ctx.params.id);
          if (!deleted) {
            return notFoundProblem("Note not found.");
          }
          return empty(204);
        },
      }),
    },
  },
});

export function createReferenceApp(options: ReferenceStoreOptions = {}) {
  const store = createReferenceStore(options);
  const now = options.now ?? Date.now;
  const startedAtMs = now();

  return defineApp({
    secureHeaders: true,
    bodyBudget: 64 * 1024, // 64 KiB JSON payload budget
    openapi: {
      document: {
        title: "Lugas Reference Notes API",
        version: "1.0.0",
        description:
          "Self-contained reference application demonstrating Lugas routing, validation, bearer-token guards, per-user CRUD, RFC 9457 Problem Details, and OpenAPI 3.1.",
      },
      path: "/openapi.json",
      ui: true,
    },
    services: {
      store,
      startedAtMs,
      now,
    } satisfies ReferenceServices,
    routes: {
      "/": {
        GET: new Response(
          `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Lugas Reference Notes API</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 3rem auto; padding: 0 1.25rem; color: #111827; line-height: 1.6; }
    h1 { margin-bottom: 0.25rem; }
    .note { color: #6b7280; margin-top: 0; }
    ul { padding-left: 1.25rem; }
    a { color: #2563eb; text-decoration: none; }
    a:hover { text-decoration: underline; }
    code { background: #f3f4f6; padding: 0.15rem 0.35rem; border-radius: 4px; font-size: 0.9em; }
  </style>
</head>
<body>
  <h1>Lugas Reference Notes API</h1>
  <p class="note">Status: <strong>ok</strong> &middot; Demo-only in-memory auth &amp; notes storage</p>
  <h2>Explore</h2>
  <ul>
    <li><a href="/docs"><code>GET /docs</code></a> &mdash; Interactive Scalar API Reference</li>
    <li><a href="/openapi.json"><code>GET /openapi.json</code></a> &mdash; OpenAPI 3.1 JSON Specification</li>
    <li><a href="/health"><code>GET /health</code></a> &mdash; JSON Health Check</li>
  </ul>
  <h2>API Routes</h2>
  <ul>
    <li><code>POST /auth/register</code>, <code>POST /auth/login</code>, <code>GET /auth/me</code>, <code>POST /auth/logout</code></li>
    <li><code>GET /notes</code>, <code>POST /notes</code>, <code>GET /notes/:id</code>, <code>PATCH /notes/:id</code>, <code>DELETE /notes/:id</code></li>
  </ul>
</body>
</html>`,
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-content-type-options": "nosniff",
            },
          },
        ),
      },
      "/health": {
        GET: route({
          openapi: {
            operationId: "getHealth",
            summary: "Service health check",
            tags: ["System"],
            responses: {
              200: { description: "Service is healthy" },
            },
          },
          handler: (ctx) =>
            json(200, {
              status: "ok" as const,
              service: "lugas-reference-app" as const,
              uptimeMs: Math.max(0, ctx.services.now() - ctx.services.startedAtMs),
            }),
        }),
      },
    },
    modules: [authModule, notesModule],
    notFound: () => notFoundProblem("The requested endpoint does not exist."),
    onError: () =>
      problem(500, {
        type: "urn:lugas:reference:internal-error",
        title: "Internal Server Error",
        status: 500,
        detail: "An unexpected internal error occurred.",
        code: "INTERNAL_ERROR",
      }),
  });
}

export type ReferenceApp = ReturnType<typeof createReferenceApp>;

export const app = createReferenceApp();
export default app;
