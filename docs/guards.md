---
type: Guide
title: Guards and Typed Context
status: current
tags:
- guide
- guards
- context
---

# Guards and typed context

Guards are named, ordered functions that run **before** a route handler (ADR-0011). A guard either enriches the request context (authentication, tenant resolution, feature flags) or short-circuits with a `Response` (401, 403, rate-limit …). There is no implicit middleware: every guard on a route appears in its `before` array, in execution order, and in the manifest.

## Defining a guard

`guard()` takes exactly two keys — a stable `name` (it appears in manifests and diagnostics) and a `handler`. Anything else is rejected at creation (`LUGAS_GUARD_002`).

```ts
import { guard, json } from "lugas";

const authenticate = guard({
  name: "authenticate",
  handler: ({ request }) => {
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return json(401, { error: "Missing or invalid Bearer token" });
    }
    const token = authorization.slice(7);
    if (token !== "admin-token" && token !== "member-token") {
      return json(401, { error: "Invalid token credentials" });
    }
    return { user: { id: "usr_123", role: "admin" } };   // enrichment object
  },
});
```

The handler receives `{ request, services, ...earlier enrichments }` and may return:

- **an enrichment object** — merged into the context for later guards and the handler;
- **a `Response`** (typed helper or native) — the route short-circuits; later guards and the handler never run;
- **a `Promise` of either** — guards may be async, per guard (mixed chains are fine).

Returning `undefined` or a primitive is a compile-time type error, and the executor rejects it at runtime — a guard that forgets to decide cannot slip through.

## Attaching guards

Guards are listed per method, in execution order:

```ts
import { defineApp, defineModule, route, json } from "lugas";

export default defineApp({
  routes: {
    "/public": {
      GET: route({ handler: () => json(200, { message: "public" }) }),
    },
    "/profile": {
      GET: route({
        before: [authenticate],
        handler: (ctx) => json(200, { user: ctx.user }),
      }),
    },
    "/admin/dashboard": {
      GET: route({
        before: [authenticate, requireAdmin],   // ordered: auth first, then role check
        handler: (ctx) => json(200, { user: ctx.user, adminVerified: ctx.adminVerified }),
      }),
    },
  },
});
```

Ordering is the contract: `requireAdmin` runs only if `authenticate` enriched (not short-circuited), and it can read `ctx.user`. The same guard list syntax works inside modules, and guards compose with validation — guards run after **all** validation slots (params, query, headers, and body) and immediately before the handler in the compiled pipeline. A guard therefore never sees an invalid body first: cheap rejection of unauthenticated traffic before body parsing is a deployment concern (front it with a proxy or declare the route without a body slot), not a guard-ordering guarantee.

## First-party guard factories

- [`rateLimit()`](./rate-limit.md) enforces an application-scoped quota and rejects over-limit requests with `429`.
- [`csrfGuard({ trustedOrigins })`](./cookies.md#csrf-protection) checks the origin of unsafe requests to cookie-authenticated browser routes.
- [`websocketOriginGuard({ trustedOrigins })`](./websockets.md#cookie-authenticated-sockets) requires an allowed `Origin` before WebSocket upgrade.

Origin guards add no context fields and do not authenticate callers. Both snapshot a non-empty list of unique, exact serialized HTTP(S) origins such as `https://app.example.com` or `http://localhost:3000`. Use `new URL(value).origin` to see the serialized form; omit trailing slashes, paths, query strings, fragments, credentials, and default ports. Wildcards, `null`, duplicates, and unknown own config keys (even if `undefined`) throw `LUGAS_ORIGIN_001` at construction.

## Typed enrichment

The handler's context type is **computed from the route descriptor**: each guard's non-`Response` return type is intersected in declaration order.

```ts
before: [authenticate]        // returns { user: { id: string; role: string } }
// ⇒ handler ctx.user is { id: string; role: string }

before: [authenticate, requireAdmin]
// ⇒ ctx.user AND ctx.adminVerified (boolean), both present
```

Collision semantics are deliberately loud. If two guards claim the same key with **different** types, the property collapses to `never` at compile time — mirroring the runtime, which refuses the silent shadow. Identical types merge cleanly.

Reserved framework keys (`request`, `services`, `params`, `query`, `headers`, `body`) can never be overwritten by an enrichment; the runtime throws if one attempts it.

## Reading earlier enrichments inside a guard

Inside a guard, earlier guards' enrichments arrive through the context index signature (typed `unknown`) — the descriptor-derived types apply to the **handler**. Narrow with an ordinary runtime check:

```ts
const requireAdmin = guard({
  name: "requireAdmin",
  handler: (ctx) => {
    const user = ctx.user;   // unknown here
    const isAdmin = typeof user === "object" && user !== null && "role" in user && user.role === "admin";
    if (!isAdmin) {
      return json(403, { error: "Admin role required" });
    }
    return { adminVerified: true };
  },
});
```

This is intentional: guard order is chosen per route (`before: [a, b]` vs `[b, a]`), so a guard's input types cannot assume a particular chain.

## Guards and services

Guards close over the app's services like handlers do. Inject dependencies explicitly instead of importing module state:

```ts
import type { createClient } from "some-kv-client";

export function makeSessionGuard(kv: KVClient) {
  return guard({
    name: "session",
    handler: async ({ request }) => {
      const session = await kv.get(request.headers.get("cookie") ?? "");
      return session ? { session } : json(401, { error: "no session" });
    },
  });
}

// per app: before: [makeSessionGuard(kv)]
```

## What guards are not

- **Not middleware**: there is no app-level `use()`. A guard runs where it is listed, and the manifest records exactly that.
- **Not auth product**: Lugas ships no JWT/OAuth/session machinery — the guard contract is the integration point (see the non-goals in [`design-principles.md`](./design-principles.md)).
- **Not for static assets**: asset responses bypass the pipeline entirely.

## Where next

- [Validation](./validation.md) — the slots validated before your guards see the context.
- [Responses](./responses.md) — typed short-circuit responses and the error policy.
- [Testing](./testing.md) — asserting guard order through a real server.
