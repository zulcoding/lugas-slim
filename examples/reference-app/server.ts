/**
 * Serve entrypoint for the Lugas reference application.
 *
 * Run:
 *   bun run examples/reference-app/server.ts
 *   PORT=4000 bun run examples/reference-app/server.ts
 *   HOST=0.0.0.0 only when external access is explicitly wanted (demo auth, in-memory store).
 */
import { app } from "./app";

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "127.0.0.1";
const server = app.serve({
  port,
  hostname,
  shutdown: { signals: true },
});

console.log(`Lugas reference app listening on ${server.url}`);
console.log(`  Health:       ${server.url}health`);
console.log(`  OpenAPI JSON: ${server.url}openapi.json`);
console.log(`  Scalar Docs:  ${server.url}docs`);
console.log("  Note: Auth and note storage are in-memory demos only.");
