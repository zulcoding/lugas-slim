# Request Body Limits and Native Pass-Through

## Architecture Boundary

Lugas delegates the transport ceiling to Bun and separately limits bytes consumed by its body parsers:

1. **Bun Authority:** `Bun.serve({ maxRequestBodySize })` (or Bun's runtime default) sets the transport ceiling. No Lugas budget can raise it.
2. **Declared JSON and Multipart Routes:** When a route declares a `body` schema or `form()` descriptor, Lugas reads the body once and counts bytes before parsing it.
3. **Undeclared Routes (Pass-Through):** For routes without a `body` schema, Lugas performs zero stream reading or decoding. The native `request.body` (ReadableStream), `request.text()`, `request.formData()`, `request.blob()`, and `request.arrayBuffer()` remain fully available for direct handler access.
4. **Diagnostic Redaction:** Validation error responses and unexpected failure Problem Details never embed raw payload fragments or stack traces.

## Configuring the server ceiling

`app.serve()` accepts `maxRequestBodySize` (a number of bytes) and forwards it to `Bun.serve`:

```ts
const server = app.serve({ port: 3000, maxRequestBodySize: 1024 * 1024 });
```

This is a named, typed field of the serve options (`SafeServeOptions`). When it is not supplied, Bun's own runtime default applies at the transport layer.

## Observed transport rejection (pinned behavior, Bun 1.4.x)

The ceiling is enforced by Bun **while consuming the body**, before Lugas parses, validates, or routes the request to a handler. On the supported Bun 1.4.x line this rejection is observed — and pinned by `tests/security/body-limits.test.ts` — as:

- **status `413` with an empty body**;
- **inclusive boundary:** a body of exactly `maxRequestBodySize` bytes is accepted; a larger body is rejected;
- **header-independent:** streamed requests without a `Content-Length` header are counted by consumed bytes and bounded by the same ceiling;
- **no handler execution:** a rejected request never reaches schema validation, the handler, or any application mutation;
- **outside the Lugas error envelope:** the `413` is a transport-level rejection produced before the framework sees a parseable request — it is *not* an RFC 9457 Problem Details response. Validation failures (for example malformed JSON on a declared-body route) remain Lugas `400` Problem Details responses; the two are distinct failure classes and are tested separately.

Client-side aborts while a body is still streaming are transport failures as well: the client observes its own abort error, and no fabricated response or handler execution occurs.

## Body budgets (ADR-0019, SEC-001)

Framework-parsed JSON and multipart bodies have a **1 MiB (1,048,576 byte) default**. This is a limit on the entire raw body, not just its parsed values or files.

- **Selection:** `selectedBudget = route.budget ?? app.bodyBudget ?? 1_048_576`. Use `route({ budget })` or `defineApp({ bodyBudget })` to allow uploads larger than the default. The route budget overrides the app budget and can be lower or higher.
- **Ceiling:** Lugas resolves the budget per request against the receiving listener. When that listener's `maxRequestBodySize` is explicitly configured, the effective budget is `min(selectedBudget, maxRequestBodySize)`. Otherwise Lugas uses the selected budget, and Bun still enforces its runtime ceiling independently.
- **Startup validation:** An explicit app or route budget above the configured ceiling fails at `serve()` (`LUGAS_BODY_003`). The framework default never causes this error; a smaller ceiling simply clamps it. Invalid budget values fail at definition (`LUGAS_BODY_001`).
- **Inclusive boundary:** JSON and multipart accept exactly the effective budget in bytes and reject one byte more. An oversized `Content-Length` is refused before reading, and the stream is counted even without that header. Overflow stops consumption before parsing, body schema validation, or handler execution.
- **Rejection envelope:** Parser budget violations return `413` **Problem Details** (`BODY_BUDGET_EXCEEDED`). If Bun rejects the request at the transport ceiling, the result is a bare, empty-body `413` instead.
- **Raw routes:** Without a declared `body`, Lugas does not read or limit the body; only the transport ceiling applies. A route `budget` without a `body` fails with `LUGAS_BODY_002`.

## Scope note

If the same app is served more than once, each listener's parser clamp binds to that listener's own `maxRequestBodySize` (Bun passes the receiving server to route handlers): a second listener with a smaller ceiling does not change the first listener's behavior, and vice versa. Each listener also enforces its own Bun transport ceiling.
