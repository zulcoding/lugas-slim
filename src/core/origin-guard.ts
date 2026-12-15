import { diagnostic } from "../internal/diagnostics";
import { guard } from "./guard";
import { problem, type ProblemFields, type TypedResponse } from "./response";
import type { GuardDescriptor } from "./types";

export type TrustedOriginsConfig = {
  /** Exact serialized HTTP(S) origins, without wildcards, paths, or trailing slashes. */
  readonly trustedOrigins: readonly string[];
};

type OriginGuardResult = {} | TypedResponse<403, ProblemFields>;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const CONFIG_HINT = "pass { trustedOrigins: [...] } with unique, exact serialized http/https origins";

function parseHttpUrl(value: string): URL | null {
  const parsed = URL.parse(value);
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:") ? parsed : null;
}

function parseRefererOrigin(value: string): string | null {
  if (/[\s\p{Cc}\\,#]/u.test(value)) return null;

  const origin = parseHttpUrl(value)?.origin;
  if (origin === undefined) return null;
  return value === origin || value.startsWith(`${origin}/`) || value.startsWith(`${origin}?`) ? origin : null;
}

function snapshotOrigins(config: TrustedOriginsConfig, factory: string): ReadonlySet<string> {
  function failInvalid(detail: string): never {
    throw diagnostic("LUGAS_ORIGIN_001", `${factory}(): ${detail}`, { hint: CONFIG_HINT });
  }

  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    failInvalid("config must be an object");
  }
  if (Reflect.ownKeys(config).some((key) => key !== "trustedOrigins")) {
    failInvalid("unknown config key");
  }
  const entries = Object.hasOwn(config, "trustedOrigins") ? config.trustedOrigins : undefined;
  if (!Array.isArray(entries) || entries.length === 0) {
    failInvalid("'trustedOrigins' must be a non-empty array");
  }

  const origins = new Set<string>();
  const length = entries.length;
  for (let index = 0; index < length; index++) {
    const entry: unknown = Object.hasOwn(entries, index) ? entries[index] : undefined;
    if (typeof entry !== "string" || entry.includes("*") || parseHttpUrl(entry)?.origin !== entry) {
      failInvalid(`'trustedOrigins' entry at index ${index} must be an exact serialized http/https origin`);
    }
    if (origins.has(entry)) {
      failInvalid(`duplicate 'trustedOrigins' entry at index ${index}`);
    }
    origins.add(entry);
  }
  return origins;
}

function blocked(): TypedResponse<403, ProblemFields> {
  return problem(403, { title: "Forbidden", status: 403, detail: "Request origin is not allowed." });
}

export function csrfGuard(config: TrustedOriginsConfig): GuardDescriptor<unknown, OriginGuardResult> {
  const origins = snapshotOrigins(config, "csrfGuard");
  return guard({
    name: "csrf",
    handler: ({ request }): OriginGuardResult => {
      if (SAFE_METHODS.has(request.method)) return {};

      const origin = request.headers.get("origin");
      if (origin !== null) return origins.has(origin) ? {} : blocked();

      const referer = request.headers.get("referer");
      const refererOrigin = referer === null ? null : parseRefererOrigin(referer);
      return refererOrigin !== null && origins.has(refererOrigin) ? {} : blocked();
    },
  });
}

export function websocketOriginGuard(config: TrustedOriginsConfig): GuardDescriptor<unknown, OriginGuardResult> {
  const origins = snapshotOrigins(config, "websocketOriginGuard");
  return guard({
    name: "websocket-origin",
    handler: ({ request }): OriginGuardResult => {
      const origin = request.headers.get("origin");
      return origin !== null && origins.has(origin) ? {} : blocked();
    },
  });
}
