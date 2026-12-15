---
type: Guide
title: Cookies and Auth Interop
status: current
tags:
- guide
- cookies
- auth-interop
---

# Cookies and auth interop

Lugas ships two cookie primitives — a reader and a writer — and deliberately nothing more. No session store, no signing, no identity: cookie-based auth is an application composition over [guards](./guards.md), and auth libraries (Better Auth is the documented example) integrate as ordinary dependencies. See [ADR-0027](https://github.com/ther12k/lugas/blob/main/docs/okf/decisions/0027-cookies-auth-interop.md) for the contract.

## Reading cookies

`parseCookies(request)` parses the request's `Cookie` header (RFC 6265 cookie-pair syntax, Lugas leniency) into a null-prototype `Record<string, string>`. It is **lenient by design**: malformed pairs are skipped, never thrown — a bad header must not become a per-request 500.

```ts
import { parseCookies } from "lugas";

const cookies = parseCookies(ctx.request);   // Record<string, string>
const token = cookies["session"];            // string | undefined
```

Rules worth knowing:

- A missing, empty, or entirely skipped `Cookie` header returns an empty dictionary with the same null prototype.
- The dictionary has no inherited methods. Cookie names such as `__proto__`, `constructor`, and `hasOwnProperty` are ordinary own keys when present. Use `Object.hasOwn(cookies, name)` for membership and `Object.keys(cookies)` to list names.
- For duplicate names, Lugas keeps the last occurrence. This is a Lugas policy, not an RFC 6265 requirement.
- Quoted values keep their quotes (`a="v"` → `"v"` with the quotes intact); percent-decoding is the application's choice, not the framework's.
- Segments starting with `$` are skipped as reserved; valueless names map to the empty string.

## Setting cookies

`cookie(name, value, attrs?)` serializes one `Set-Cookie` entry and composes with the typed response helpers through `init.headers` — a `[name, value][]` array preserves **multiple** `Set-Cookie` headers. It does not apply session defaults.

Serialization is **strict, fail-closed**. Invalid name/value tokens throw `LUGAS_COOKIE_001`. Values may be empty or contain RFC 6265 cookie-octets: visible ASCII other than `"`, `,`, `;`, and `\` (paired outer double quotes are allowed). Whitespace, controls, and non-ASCII are not allowed; encode richer values with `encodeURIComponent` yourself.

Invalid attributes or combinations throw `LUGAS_COOKIE_002`. Only own properties are considered. At runtime, `undefined` is equivalent to omission for recognized attributes; unknown own keys throw regardless of value, including `undefined`. If you previously passed a larger config object, select only the attributes below and check their values against the table: malformed attributes now throw too. Pass a non-array object or omit the argument.

| Attribute | Rules |
|---|---|
| `path` | Starts with `/` and contains only visible ASCII, excluding `;` and `\`. Spaces, control characters (including DEL), and non-ASCII are rejected. |
| `domain` | Dot-separated labels of 1–63 ASCII letters, digits, or hyphens, with no leading or trailing hyphen per label. An optional single leading dot is allowed. The entire value is at most 253 characters. Empty labels, whitespace, controls, `;`, underscores, and non-ASCII are rejected. |
| `maxAge` | A safe integer number of seconds. Zero or negative expires the cookie immediately. |
| `expires` | A valid `Date` with UTC year 1601–9999, serialized as IMF-fixdate. Prefer `maxAge`. |
| `httpOnly`, `secure`, `partitioned` | Booleans when supplied. `partitioned: true` requires `secure: true`. |
| `sameSite` | `"strict"`, `"lax"`, or `"none"`. `"none"` requires `secure: true`. |

Cookie name prefixes are checked case-insensitively: `__Secure-` requires `secure: true`; `__Host-` requires `secure: true`, `path: "/"`, and no `domain`.

## Host-only session cookie

For an HTTPS application, set `HttpOnly`, `Secure`, `SameSite=Lax`, and `Path=/`, and omit `Domain`. Without `Domain`, the cookie is **host-only**: the browser sends it only to the exact host that set it, not to that host's subdomains. Prefer the `__Host-` prefix so browsers enforce the host-only, root-path, and Secure requirements too.

```ts
import { cookie, json, route } from "lugas";

const sessionAttrs = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

route({
  handler: () =>
    json(200, { ok: true }, {
      headers: [
        ["set-cookie", cookie("__Host-session", token, sessionAttrs)],
        ["set-cookie", cookie("theme", "dark", { path: "/" })],
      ] as [string, string][],
    }),
});
```

For `token = "tok"`, the first `Set-Cookie` entry is `__Host-session=tok; Path=/; Secure; HttpOnly; SameSite=Lax`.

Omit `maxAge` and `expires` for a browser-session cookie (browser session restore can retain it). For a persistent cookie, set a positive `maxAge` in seconds no longer than the server-side session lifetime. Applications still enforce server-side expiry and revocation. `SameSite=Lax` is not a complete CSRF defense: it distinguishes sites, not origins. Compose the cookie with the [CSRF guard](#csrf-protection).

### Deleting the session cookie

On logout, expire the cookie from the same HTTPS host: use the same name and attributes (`Path`, `Secure`, `HttpOnly`, `SameSite`, and no `Domain`), with an empty value and `maxAge: 0`:

```ts
["set-cookie", cookie("__Host-session", "", { ...sessionAttrs, maxAge: 0 })]
```

This emits `__Host-session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`. Deleting the browser cookie does not revoke the session on the server.

## Auth interop recipe (Better Auth)

The pattern is one guard: read the session cookie, validate it against your auth library, return enrichment or a short-circuit. Better Auth (or any cookie-session library) composes exactly this way — Lugas adds no wrapper and takes no dependency.

```ts
import { guard, json, parseCookies, route } from "lugas";
import { betterAuth } from "better-auth";           // application dependency
import { toNodeHeaders } from "./header-bridge";    // if the library wants Node-style headers

const auth = betterAuth({ /* your config: database, secret, … */ });

const authGuard = guard({
  name: "auth",
  handler: async ({ request }) => {
    const cookies = parseCookies(request);
    const raw = cookies[auth.options.cookies?.sessionToken?.name ?? "better-auth.session_token"];
    if (raw === undefined) return json(401, { error: "no session" });

    // Application-owned validation — call the library with the cookie value.
    const session = await auth.api.getSession({ headers: { cookie: `${name}=${raw}` } });
    if (!session) return json(401, { error: "invalid session" });
    return { user: session.user, session: session.session };
  },
});

route({
  before: [authGuard],
  handler: (ctx) => json(200, { userId: ctx.user.id }),
});
```

What Lugas owns: the two primitives and the guard contract. What the application owns: the library, its configuration, its database, and what lands in the enrichment. Signed cookies, if you want them without a library, are a ~10-line recipe — hash `value` with an HMAC and your secret, verify in the guard; Lugas will not grow a signing API (ADR-0027 alternatives record why).

## CSRF protection

For cookie-authenticated browser routes, issue a [host-only session cookie](#host-only-session-cookie) and require both `csrfGuard()` and your application's auth guard. This example checks origin first, so a rejected origin returns `403` without calling the auth guard. Putting auth first is also valid; the first rejection wins. A trusted origin never authenticates a session.

```ts
import { csrfGuard, route } from "lugas";
import { authGuard } from "./auth";

const csrf = csrfGuard({ trustedOrigins: ["https://app.example.com"] });

const updateProfile = route({
  before: [csrf, authGuard],
  handler: updateProfileHandler,
});
```

GET, HEAD, OPTIONS, and TRACE pass without an origin check. Keep these methods read-only: they must not mutate application state. For all other methods, a present `Origin` must exactly match a configured origin. A bad `Origin` cannot fall back to a good `Referer`.

Only when `Origin` is absent does the guard check `Referer`. The header value must be a single absolute HTTP(S) URL that starts with the exact serialized origin, optionally followed by a path (`/`) or query (`?`). Whitespace, control characters, backslashes, literal commas, and fragments are not allowed. Percent-encoded paths and queries are allowed. Missing or invalid evidence returns a generic `403` Problem Details response.

Non-browser clients that send neither header cannot use the guarded unsafe routes. Apply the guard to cookie-authenticated browser routes, not APIs that authenticate exclusively with explicitly supplied bearer tokens. [CORS](./cors.md) is not CSRF protection. Apps can add CSRF tokens as defense in depth; Lugas does not issue or validate those tokens.

## Diagnostics

| Code | Thrown by | Meaning |
|---|---|---|
| `LUGAS_COOKIE_001` | `cookie()` | Invalid cookie name or value token |
| `LUGAS_COOKIE_002` | `cookie()` | Invalid attribute keys, values, or combinations; see [Setting cookies](#setting-cookies) |

Full catalog: [`diagnostics.md`](./diagnostics.md).
