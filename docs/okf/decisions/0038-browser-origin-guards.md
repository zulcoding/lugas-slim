---
type: Architecture Decision Record
title: 'ADR-0038 — Fail-Closed Browser Origin Guards'
status: accepted
tags:
- adr
- architecture
- security
- csrf
- websockets
- '0038'
---

# ADR-0038 — Fail-Closed Browser Origin Guards

## Status

Accepted by owner decision (2026-12-15, SEC-002 / SEC-003, security Slice 3). This amends [ADR-0027](0027-cookies-auth-interop.md) and [ADR-0028](0028-websockets.md) only as stated below.

## Context

Browsers attach cookies to eligible requests without the application opting in to each send. `SameSite=Lax` helps but does not enforce an exact-origin policy. CORS controls browser access to cross-origin HTTP responses, not whether an unsafe request can reach a handler, and does not apply to WebSocket handshakes. The previous WebSocket recipe let missing `Origin` through and compared only hosts.

## Decision

- Export `csrfGuard({ trustedOrigins })`, `websocketOriginGuard({ trustedOrigins })`, and `TrustedOriginsConfig` from the root. They are opt-in, ordered `before` guards named `csrf` and `websocket-origin`; neither enriches context nor authenticates a caller.
- Require a config object with the sole own key `trustedOrigins`: a non-empty array of unique, exact serialized HTTP(S) origins. Snapshot the allowlist at construction, reject unknown own keys even if `undefined` and any origin entry containing `*`, and throw `LUGAS_ORIGIN_001` on invalid config. No `null`, inferred request host, or missing-header bypass is supported.
- `csrfGuard` passes GET, HEAD, OPTIONS, and TRACE without inspecting origin headers; these methods must not mutate state. For other methods, a present `Origin` must match exactly. Only if `Origin` is absent may a single absolute HTTP(S) `Referer` supply an allowlisted URL origin. The header value must equal the serialized origin or start with it followed by `/` or `?`, and must not contain whitespace, control characters, backslashes, commas, or fragments. Percent-encoded paths and queries are permitted. Missing or invalid evidence fails closed.
- `websocketOriginGuard` always requires an exact `Origin` match, including on the GET handshake. It never falls back to `Referer`. Ordinary guard short-circuiting handles rejection before the Bun upgrade.
- Both guards reject with a typed RFC 9457 `403` problem without reflecting request header values. Apply them independently of auth on cookie-authenticated browser endpoints; do not add session management, signing, identity, or CSRF token machinery. Applications may add token-based defense in depth.

## Consequences

- Opt-in composition replaces the fail-open WebSocket recipe and narrows ADR-0027's rejection of first-party CSRF middleware without changing the cookie primitives.
- Unsafe requests without either header are denied. Non-browser WebSocket clients must explicitly send `Origin`; clients able to set these headers are not authenticated by them.
- Applications must enumerate trusted origins including scheme and port, and decide guard ordering. No routing, CORS, or upgrade pipeline changes are needed.

## Alternatives considered

- **CORS or `SameSite` alone:** rejected; neither substitutes for the endpoint's origin policy.
- **Host-only or missing-header bypass:** rejected; a host comparison loses scheme information, and accepting missing evidence defeats fail-closed protection.
- **CSRF token middleware:** remains application-owned under ADR-0027; it depends on token issuance and validation policy.

## Evidence

See `docs/reports/issues/SEC-003.md` for real HTTP and WebSocket integration coverage and configuration regressions.
