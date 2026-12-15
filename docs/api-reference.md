# Lugas API Reference

## Root subpath (`lugas`)

| Export | Kind | Status |
|---|---|---|
| `defineApp(config)` | function | stable |
| `defineModule(config)` | function | stable |
| `route(config)` | function | stable |
| `guard(config)` | function | stable |
| `csrfGuard({ trustedOrigins })` | guard factory for unsafe browser requests | new (SEC-002) |
| `websocketOriginGuard({ trustedOrigins })` | guard factory for pre-upgrade WebSocket requests | new (SEC-003) |
| `TrustedOriginsConfig` | shared origin guard config type | new (SEC-002 / SEC-003) |
| `bindServices<TServices>()` | factory → `{ route, guard }` | new (RF-1) |
| `service(config)` | function | stable (M7-004) |
| `drizzleService(config)` | `lugas/drizzle` function | new (M9-001) |
| `parseCookies(request)` | function | new (M9-002) |
| `cookie(name, value, attrs?)` | function | new (M9-002) |
| `websocket(config)` | function | new (M9-003) |
| `secureHeaders` / `health` | `defineApp()` config | new (M9-004) |
| `form(config)` | body codec function (`repeated: "last-wins" \| "preserve"`) | new (M9-005; `repeated` new in RF-3) |
| `telemetry` (`onRequestStart`/`onRequestEnd`) | `defineApp()` config | new (M9-006) |
| `compression` / `etag` | `defineApp()` config | new (M9-007) |
| `rateLimit(config)` / `createMemoryRateLimitStore()` | guard factory functions | new (M9-008) |
| `sse(config)` | function | new (M8-002) |
| `formatSseEvent(input)` | function | new (M8-002) |
| `json(status, data)` | function | stable |
| `text(status, body)` | function | stable |
| `empty()` | function | stable |
| `problem(status, fields)` | function | stable |
| `redirect(location)` | function | stable |

Types: `AppConfig`, `LugasAppInstance`, `ModuleConfig`, `RouteConfig`, `GuardConfig`, `ServiceBound`, `ServiceConfig`, `SpaConfig`, `ServiceDescriptor`, `LugasLifecycle`, `ShutdownOutcome`, `ShutdownOptions`, `CorsConfig`, `CorsOriginDecision`, `CorsOriginInput`, `SseConfig`, `SseWriter`, `SseEventInput`, `CookieAttrs`, `WebSocketConfig`, `WebSocketEventContext`, `WebSocketMessage`, `ServerWebSocketLike`, `SecureHeadersConfig`, `HealthConfig`, `FormConfig`, `FormDescriptor`, `MultipartBody`, `TelemetryConfig`, `TelemetryRequestStart`, `TelemetryRequestEnd`, `TelemetryErrorClass`, `CompressionConfig`, `CompressionEncoding`, `EtagConfig`, `LoggingConfig`, `LugasLogEntry`, `LugasLogFields`, `LugasLogLevel`, `LogSink`, `OpenApiConfig`, `OpenApiDocumentInfo`, `OpenApiRouteMetadata`, `OpenApiUiConfig`, `CompiledOpenApi`, `ProblemFields`, `RedirectStatus`, `TypedResponse`, `AppContract`

`defineApp()` also accepts `assets` (opt-in, ADR-0018): `{ files: { "/robots.txt": "./public/robots.txt" }, dirs: { "/assets/*": "./public/assets" } }`. File mappings are literal exact paths; directory mounts are explicit prefixes ending in `/*`. Native directory mounts (`assets.dirs`) are supported on Linux only (relying on kernel `openat2(RESOLVE_IN_ROOT)` for symlink containment); configuring `dirs` on macOS or Windows fails closed before startup (`LUGAS_ASSET_004`). The documented kernel floor for directory mounts is **Linux 5.6** (`openat2` was introduced in 5.6; on older kernels containment is not guaranteed and directory mounts are out of contract — runtime capability enforcement is a tracked revisit trigger in ADR-0018). File mappings (`assets.files`) are supported across all platforms. Assets are served natively by Bun through GET/HEAD; other methods reach the app's not-found policy (no 405). Ownership conflicts with API routes are rejected at startup (`LUGAS_ASSET_002`). Asset routes are outside the manifest and the request pipeline (no guards, no `onError`). A file mapping may also be `{ path, cacheControl }` (ADR-0037): an explicitly identified content-hashed asset served as a lazy file-backed pipeline handler carrying the cache header.

`defineApp()` also accepts `spa` (opt-in, ADR-0037): `{ shell: "./dist/index.html", navigations: ["/", "/app/*"] }` serves an already-built frontend from the same process. The shell is a policy-capable file-backed handler at every declared navigation (secure headers/CORS/logging apply; revalidation cache policy); ownership is application-declared and fail-closed — navigations overlapping routes, assets, health, OpenAPI paths, or each other reject at startup (`LUGAS_SPA_001/002`); HEAD serves headers only; other methods never receive the shell. Details: [`docs/spa.md`](spa.md).

### SPA hosting (ADR-0037)

Opt-in same-origin hosting of a built frontend: explicit navigation ownership, a pipeline-capable shell, and long-lived caching for explicitly identified content-hashed assets. No SSR, no runtime build, no catch-alls. See [`docs/spa.md`](spa.md).

### Body budgets (ADR-0019)

For a declared JSON or multipart `body`, Lugas selects the first configured byte limit from `route({ budget })` and `defineApp({ bodyBudget })`, falling back to 1 MiB. Use an explicit budget for larger uploads. Lugas clamps the selected budget per request to any explicit `serve({ maxRequestBodySize })` ceiling. Only explicit above-ceiling budgets fail at `serve()` (`LUGAS_BODY_003`); a route budget without a declared body fails with `LUGAS_BODY_002`. Exceeding the parser budget returns `413` Problem Details (`BODY_BUDGET_EXCEEDED`) before body validation or handler execution; Bun's transport rejection is a separate bare `413`.

### CORS (ADR-0022)

`defineApp({ cors })` enables the first-party, opt-in, app-level CORS policy: `origin` (exact string, allowlist, `"*"`, or sync/async callback), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials`, `maxAge`. When configured, every response carries `Vary: Origin`; allowed origins receive `Access-Control-Allow-Origin` (+ credentials/exposed headers as configured); preflights are answered `204` before application handlers (denied preflights get `204` with `Vary` only, so the browser fails them). Pipeline-bypass route kinds (static `Response`, `Bun.file`, `{ dir }`) and `assets` are rejected at startup when `cors` is configured (`LUGAS_CORS_004`). Absent `cors`, behavior is unchanged. Details: [`docs/cors.md`](cors.md).

### Cookies (ADR-0027)

`parseCookies(request)` reads the request's `Cookie` header into a null-prototype `Record<string, string>`, including for missing or empty input. Malformed pairs are skipped; Lugas keeps the last occurrence of duplicate names. Use `Object.hasOwn(cookies, name)` to check membership. `cookie(name, value, attrs?)` serializes a `Set-Cookie` entry that composes with typed response helpers through `init.headers` as `[name, value][]` for multiple cookies. Invalid name/value tokens throw `LUGAS_COOKIE_001`; unknown own keys, invalid attribute values, and invalid combinations (including prefix and `Secure` requirements) throw `LUGAS_COOKIE_002`. No session defaults, signing, session store, or auth API. See the [attribute grammar](cookies.md#setting-cookies) and [host-only session recipe](cookies.md#host-only-session-cookie).

### WebSockets (ADR-0028)

`websocket({ before?, params?, query?, headers?, message, open?, close?, drain? })` declares a WebSocket route whose upgrade decision runs through the ordinary compiled pipeline: guards short-circuit the handshake with real HTTP responses, schema slots validate before the upgrade, and the ADR-0020 traffic gate holds upgrades during service init. Handlers receive Bun's native `ServerWebSocket` unwrapped plus the descriptor-derived context (`message` required). Requests that reach the upgrade decision without WebSocket handshake headers get `426` Problem Details; an origin guard may return `403` first. `lugasLifecycle.shutdown()` closes open sockets with `1001 Going Away` before the drain; a custom `serve()` websocket option conflicts with declared routes (`LUGAS_WS_002`). Details: [`docs/websockets.md`](websockets.md).

### Browser origin guards (ADR-0038)

Place `csrfGuard({ trustedOrigins })` or `websocketOriginGuard({ trustedOrigins })` in `before`. `TrustedOriginsConfig` requires a non-empty list of unique, exact serialized HTTP(S) origins without wildcards; both factories snapshot it at construction or throw `LUGAS_ORIGIN_001`. The guards add no context fields and reject with a typed `403` Problem Details response. `csrfGuard()` skips safe methods; on other methods it uses an unambiguous absolute HTTP(S) `Referer` only if `Origin` is absent. `websocketOriginGuard()` always requires `Origin`, without fallback. Neither guard replaces authentication. See [CSRF protection](cookies.md#csrf-protection) and [cookie-authenticated sockets](websockets.md#cookie-authenticated-sockets).

### Compression and ETag (ADR-0033)

`defineApp({ compression })` negotiates gzip/deflate (native codecs; no brotli — dependency rule) with q-values, structural skips (SSE, pre-encoded, ranged, tiny, non-compressible), and `Vary: Accept-Encoding` on compressible responses. `defineApp({ etag })` computes strong-by-default SHA-1 validators over uncompressed GET/HEAD bodies; matching `If-None-Match` (tokens, lists, `*`) answers `304` before compression runs. Application-set etags win; skipped responses are byte-identical. Details: [`docs/compression.md`](compression.md).

`rateLimit({ limit, windowMs, store, key?, keyPrefix?, message? })` is a first-party guard factory: under the limit it enriches the context with `{ rateLimit: { limit, remaining, resetAt } }`; at limit+1 it short-circuits `429` with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and an RFC 9457 body. Storage is application-owned behind a structural two-method interface — no store client is imported or bundled; `createMemoryRateLimitStore()` is a non-durable single-process reference for tests and examples. Details: [`docs/rate-limit.md`](rate-limit.md).

### Telemetry hooks (ADR-0032)

`defineApp({ telemetry: { onRequestStart?, onRequestEnd? } })` — dependency-free request events: `request.start` (method, path, route, requestId when `logging.requestIds` is on) and `request.end` (+status, durationMs, errorClass), scalar-only and redacted by construction. Request-end includes `lugasLifecycle.track(task, request)`-correlated work (the drain boundary). The OpenTelemetry span adapter is a documented recipe (`docs/telemetry.md`); `@opentelemetry/api` is never a Lugas dependency. Details: [`docs/telemetry.md`](telemetry.md).

### Multipart forms (ADR-0030)

`body: form(config?)` is a bounded multipart body codec for the existing body slot: the raw body is read stream-wise up to the effective body budget (Content-Length refused pre-read; overrun aborted at the cap — `413 BODY_BUDGET_EXCEEDED`), then parsed by the platform `FormData` implementation over the buffered bytes. `ctx.body = { fields, files }` with native `File` values, repeated names last-wins. Limits `maxFields`/`maxFiles`/`maxFileSize` reject with `413 FORM_LIMIT_EXCEEDED`; unparseable bodies with `400 MALFORMED_MULTIPART`; wrong media type with `415`. Invalid limits fail closed (`LUGAS_FORM_001`). Details: [`docs/uploads.md`](uploads.md).

### Production hardening (ADR-0029)

`defineApp({ secureHeaders })` applies a conservative, fill-if-absent security-header policy to every pipeline response — defaults `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`; `contentSecurityPolicy` (explicit string) and `hstsMaxAge` are strictly opt-in, never defaulted. `defineApp({ health })` mounts `GET /health` (liveness — bypasses the traffic gate, answers 200 from boot onward) and `GET /ready` (readiness — 503 while init is pending or after startup failure, 200 once every service init settles); paths renamable, collisions fail closed (`LUGAS_HEALTH_002`). Details: [`docs/production.md`](production.md).

### Server-Sent Events (ADR-0023)

`sse({ start, heartbeatMs? })` returns a streaming `text/event-stream; charset=utf-8` response (`Cache-Control: no-cache`). `start(writer)` runs synchronously and may return a cleanup function that runs **exactly once** when the stream ends — `writer.close()`, client disconnect, or server force-close. The writer offers `send({ data, event?, id?, retry? })` (JSON-serializable data; `false` after end), `comment`, `retry`, `close`, and a `desiredSize` backpressure readout. The frame serializer is exported as `formatSseEvent`. Throwing `start` surfaces as a redacted `500` problem; diagnostics `LUGAS_SSE_001`/`LUGAS_SSE_002`. No broker, fan-out, or replay; `last-event-id` is an application concern. Details: [`docs/sse.md`](sse.md).

### Structured Logging (ADR-0024)

`defineApp({ logging })` configures structured logging with an explicit sink contract: `level` (default "info"), `sink` (pluggable `(entry) => void`), `requestIds` (`x-request-id` header + correlated id), and `access` (per-request entry). Scalar-only fields ensure redaction by construction: bodies, headers, and cookies are never logged by the framework. Details: [`docs/logging.md`](logging.md).

### OpenAPI 3.1 and Scalar (ADR-0025)

`defineApp({ openapi })` generates a canonical OpenAPI 3.1 document from routing facts and declared schemas, served as JSON at `path` (default `/openapi.json`), with an optional zero-dependency Scalar CDN HTML shell at `ui.path` (default `/docs`). Standard JSON Schema is feature-detected (`~standard.jsonSchema`); validators without a representation document structure only (never guessed shapes). RFC 9457 Problem Details is documented as the standard error component. `route({ openapi })` adds per-route metadata (summary, tags, operationId, responses). Path collisions with routes or assets are rejected at startup (`LUGAS_OPENAPI_002`). Details: [`docs/openapi.md`](openapi.md).

### Drizzle integration (ADR-0026, `lugas/drizzle`)

`drizzleService({ db, name, closeOnDispose? })` declares an application-owned Drizzle instance as a Lugas service: structural startup validation (`LUGAS_DRIZZLE_001`), typed `ctx.services.<name>` access with the exact instance type, deterministic lifecycle participation, and opt-in dispose through the structural `$client.close()` (`LUGAS_DRIZZLE_002` when not closable). No implicit I/O, no migrations, no transaction wrapping; the adapter never imports drizzle-orm. Details: [`docs/drizzle.md`](drizzle.md).

### Service lifecycle (ADR-0020)

`service()` attaches lifecycle behavior to one entry of `defineApp({ services })`:

```ts
import { defineApp, service } from "lugas";

defineApp({
  services: {
    db: service({
      name: "db",
      value: createDb(),
      init: async (db) => { await db.connect(); },
      dispose: async (db) => { await db.close(); },
    }),
  },
});
```

- `init` runs at serve time in declaration order (the `services` object key order) and **no Lugas handler executes before every `init` has settled**; requests arriving early are held. A startup failure disposes already-initialized services in reverse and surfaces through `server.lugasLifecycle.ready` (rejection) plus a redacted `503` on held routes. Plain (non-`service()`) values keep today's live-reference behavior and are never initialized or disposed.
- `server.lugasLifecycle.shutdown()` is idempotent and runs: stop accepting → drain in-flight requests **and** tasks registered through `track()` under a deadline (`serve({ shutdown: { drainDeadlineMs } })`, default 10s) → reverse-order disposal. Three outcomes are reported distinctly (`connectionsClosed`, `trackedWorkCompleted`, `disposalCompleted`) plus `disposalFailures`.
- **Deadline invariant:** when the deadline expires with work remaining, the outcome is unsuccessful (`cooperated: false`, `deadlineExpired: true`); connections are force-closed but services possibly still in use are **not** disposed — continuing work observes an intact resource, never fabricated success. The guarantee covers tracked work only; detached work is the application's responsibility.
- Signals are opt-in: `serve({ shutdown: { signals: true } })` handles SIGINT/SIGTERM through the same shutdown path. Importing Lugas installs no handlers and never exits the process.
- Raw/native route values (plain functions, `Response`, `Bun.file`, `{ dir }`) and asset routes bypass the framework pipeline and are therefore not lifecycle-gated.

## Client subpath (`lugas/client`)

| Export | Kind | Status |
|---|---|---|
| `createClient(options)` | function | stable |
| `parseResponse(response)` | function | stable |
| `interpolatePath(template, params)` | function | stable |
| `serializeQuery(query)` | function | stable |
| `appendQuery(path, qs)` | function | stable |
| `buildRequestInit(opts)` | function | stable |
| `formBody(values)` | function — multipart body wrapper for `form()` routes | new (RF-3) |
| `normalizeBaseUrl(url)` | function | stable |
| `joinUrl(base, path)` | function | stable |
| `CLIENT_HTTP_METHODS` | const | stable |
| `ClientPathError` | class | stable |
| `ClientQueryError` | class | stable |
| `ClientRequestError` | class | stable |
| `ClientDecodeError` | class | stable |

Types: `LugasClient`, `ClientConfig`, `MethodCallInput`, `ClientCallResult`, `ClientSuccess`, `ClientFailure`, `FrameworkProblemBody`, `FormBodyInput`, `FormBodyValue`, `FormBodyValues`, etc.

## Testing subpath (`lugas/testing`)

| Export | Kind | Status |
|---|---|---|
| `createTestServer(app, options?)` | function | stable |

Types: `TestServer`, `TestServerOptions`

## Deprecation policy (0.x)

During 0.x, breaking changes may occur between minor versions.
Deprecations require one minor release notice before removal.
No semver guarantee until 1.0.0.
