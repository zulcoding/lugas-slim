# Lugas Reference App (Notes API)

A self-contained, realistic reference application built directly on this repository's Lugas framework (`src/`), demonstrating:

- Modular route organization (`defineApp`, `defineModule`, `bindServices`)
- Request validation across `params`, `query`, `headers`, and JSON `body` using Zod (Standard Schema v1)
- Named bearer-token auth guard (`requireAuth`) with typed context enrichment
- Per-user scoped Notes CRUD
- Built-in OpenAPI 3.1 generation (`GET /openapi.json`) and Scalar API Reference UI (`GET /docs`)
- Consistent RFC 9457 Problem Details JSON errors (`application/problem+json`)
- End-to-end typed client (`client.ts`) using Lugas's `createClient` from `src/client/index`

> **Demo-only notice:** User accounts, bearer sessions, and notes are stored strictly **in memory** and reset whenever the server restarts. Passwords are hashed with Node/Bun `crypto.scryptSync` + per-user random salt and verified with `crypto.timingSafeEqual`, and tokens are random 256-bit strings, but this implementation is for local demonstration only—not production auth or persistence.

## Files

| File | Purpose |
| --- | --- |
| `app.ts` | `createReferenceApp()` factory and default `app` instance (routes, guard, OpenAPI, error policies) |
| `store.ts` | In-memory users, sessions, notes store, and `scrypt` password helpers |
| `schemas.ts` | Zod Standard Schema v1 validators for all route inputs |
| `server.ts` | Bun server entrypoint (`app.serve(...)`) |
| `client.ts` | Typed client helper (`createReferenceClient`) + runnable end-to-end demo |
| `reference-app.test.ts` | `bun test` suite covering store logic, health, auth, CRUD, validation, OpenAPI, errors, and client |

## Running

Start the server (defaults to port `3000`, override with `PORT`):

```bash
bun run examples/reference-app/server.ts
```

In a second terminal, run the typed client walkthrough against the running server:

```bash
bun run examples/reference-app/client.ts
```

Run the reference app test suite:

```bash
bun test examples/reference-app/reference-app.test.ts
```

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Health check (`{ status: "ok", service, uptimeMs }`) |
| `GET` | `/openapi.json` | Public | Generated OpenAPI 3.1 JSON document for all routes |
| `GET` | `/docs` | Public | Scalar interactive API documentation UI |
| `POST` | `/auth/register` | Public | Register user (`{ email, name, password }`) → `201` `{ user, token, tokenType }` |
| `POST` | `/auth/login` | Public | Sign in (`{ email, password }`) → `200` `{ user, token, tokenType }` |
| `GET` | `/auth/me` | Bearer | Return authenticated user profile |
| `POST` | `/auth/logout` | Bearer | Revoke current bearer token → `204` |
| `GET` | `/notes` | Bearer | List authenticated user's notes (`?search=&archived=true\|false&limit=20&offset=0`) |
| `POST` | `/notes` | Bearer | Create a note (`{ title, content?, tags? }`) → `201` `{ note }` |
| `GET` | `/notes/:id` | Bearer | Fetch one note owned by the authenticated user |
| `PATCH` | `/notes/:id` | Bearer | Update `title`, `content`, `tags`, or `archived` on an owned note |
| `DELETE` | `/notes/:id` | Bearer | Delete an owned note → `204` |

## Auth Flow (curl)

1. **Register** (returns a bearer token immediately):

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","name":"Ada","password":"demo-password-123"}' \
  | bun -e 'console.log((await Bun.stdin.json()).token)')
```

2. **Log in** later to obtain a new bearer token:

```bash
curl -s -X POST http://localhost:3000/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"demo-password-123"}'
```

3. **Call protected endpoints** with `Authorization: Bearer <token>`:

```bash
curl -s -X POST http://localhost:3000/notes \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Hello Lugas","content":"Scoped to Ada","tags":["intro"]}'

curl -s http://localhost:3000/notes \
  -H "authorization: Bearer $TOKEN"
```

4. **Log out** to revoke the token:

```bash
curl -i -X POST http://localhost:3000/auth/logout \
  -H "authorization: Bearer $TOKEN"
```

## Error Format

All application, authentication, not-found, and validation errors return RFC 9457 Problem Details JSON (`content-type: application/problem+json`), e.g.:

```json
{
  "type": "urn:lugas:reference:unauthorized",
  "title": "Unauthorized",
  "status": 401,
  "detail": "Missing or malformed Authorization Bearer token.",
  "code": "UNAUTHORIZED"
}
```
