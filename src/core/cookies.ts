/**
 * RFC 6265 cookie primitives (M9-002, ADR-0027).
 *
 * Two pure functions, no pipeline, no config surface: a lenient reader for
 * the `Cookie` request header (hostile input is skipped, never thrown) and a
 * strict, fail-closed writer for `Set-Cookie` header entries (invalid names,
 * values, or attribute combinations throw stable diagnostics at call time,
 * before anything malformed can reach the wire). The asymmetry is the
 * contract: reads are lenient because input is hostile; writes are strict
 * because output is a contract.
 *
 * No signing, no session store, no identity: those are application recipes
 * (docs/cookies.md) per the ODR-0010 standing non-goals.
 */
import { diagnostic } from "../internal/diagnostics";

/** `Set-Cookie` attributes accepted by `cookie()`. All optional; see `docs/cookies.md` for constraints. */
export type CookieAttrs = {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "strict" | "lax" | "none";
  path?: string;
  domain?: string;
  /** Lifetime in seconds; a non-positive value expires the cookie immediately. */
  maxAge?: number;
  /** Absolute expiry; `maxAge` is preferred (RFC 6265bis §5.2.1). */
  expires?: Date;
  partitioned?: boolean;
};

/**
 * Cookie-name grammar, RFC 6265 §4.1.1 token: US-ASCII excluding controls,
 * separators, and `";"`/`"="`. Non-ASCII names are rejected rather than
 * silently mangled (servers SHOULD encode names as ASCII).
 */
const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * RFC 6265 §4.1.1: zero or more cookie-octets, optionally wrapped in
 * double quotes. Cookie-octets are visible ASCII excluding DQUOTE,
 * comma, semicolon, and backslash.
 */
const VALUE_RE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;
const QUOTED_VALUE_RE = /^"[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*"$/;
const INVALID_PATH_CHAR_RE = /[\x00-\x20;\\\x7F-\uFFFF]/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const COOKIE_ATTR_KEYS = new Set<PropertyKey>([
  "httpOnly", "secure", "sameSite", "path", "domain", "maxAge", "expires", "partitioned",
] satisfies (keyof CookieAttrs)[]);

function isCookieDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  const host = domain.startsWith(".") ? domain.slice(1) : domain;
  return host.split(".").every((label) => DOMAIN_LABEL_RE.test(label));
}

/**
 * Parses the request's `Cookie` header into a null-prototype dictionary,
 * using RFC 6265 cookie-pair syntax with Lugas-specific leniency.
 * Lenient by design: malformed pairs (`"=v"`, `";;"`, empty segments) are
 * skipped; duplicated names collapse last-wins as a Lugas policy; a request
 * without a `Cookie` header yields an empty dictionary. Values are returned as parsed
 * (quotes preserved when the sender quoted them) — interpretation stays
 * application-owned.
 */
export function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("cookie");
  const cookies: Record<string, string> = Object.create(null);
  if (header === null) return cookies;
  // Parser policy: semicolons separate pairs; a leading `$` marks reserved
  // content this parser does not interpret.
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    let name: string;
    let value: string;
    if (eq === -1) {
      name = pair.trim();
      value = "";
    } else {
      name = pair.slice(0, eq).trim();
      value = pair.slice(eq + 1).trim();
    }
    if (name === "" || name.startsWith("$")) continue;
    cookies[name] = value;
  }
  return cookies;
}

/**
 * Serializes one `Set-Cookie` header entry. The returned string is meant for
 * `init.headers` of the typed response helpers — `Headers` semantics accept
 * arrays of `[name, value]` pairs, which preserves multiple `Set-Cookie`
 * headers per response:
 *
 * ```ts
 * json(200, data, { headers: [["set-cookie", cookie("session", token, { httpOnly: true })]] })
 * ```
 *
 * Fails closed with `LUGAS_COOKIE_001` (invalid name/value token) and
 * `LUGAS_COOKIE_002` (invalid attribute or attribute combination).
 */
export function cookie(name: string, value: string, attrs: CookieAttrs = {}): string {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw diagnostic("LUGAS_COOKIE_001", `cookie(): invalid cookie name ${JSON.stringify(String(name))}`, {
      hint: "names are RFC 6265 tokens: US-ASCII letters, digits, and !#$%&'*+-.^_`|~",
      context: { name: typeof name === "string" && name.length <= 64 ? name : "" },
    });
  }
  if (typeof value !== "string" || !(VALUE_RE.test(value) || QUOTED_VALUE_RE.test(value))) {
    throw diagnostic("LUGAS_COOKIE_001", `cookie(): invalid cookie value for name '${name}'`, {
      hint: 'values exclude whitespace, DQUOTE, comma, semicolon, and backslash; encode other characters (e.g. encodeURIComponent)',
      context: { name: name.slice(0, 64) },
    });
  }
  const invalidAttrs = (reason: string, hint: string) =>
    diagnostic("LUGAS_COOKIE_002", `cookie(): ${reason} for name '${name}'`, {
      hint,
      context: { name: name.slice(0, 64) },
    });
  if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs)) {
    throw invalidAttrs("attributes must be a non-array object", "pass an object with cookie attributes or omit the argument");
  }
  if (Reflect.ownKeys(attrs).some((key) => !COOKIE_ATTR_KEYS.has(key))) {
    throw invalidAttrs("unknown attribute", "allowed keys: httpOnly, secure, sameSite, path, domain, maxAge, expires, partitioned");
  }
  const readOwnAttr = <Key extends keyof CookieAttrs>(key: Key): CookieAttrs[Key] | undefined =>
    Object.hasOwn(attrs, key) ? attrs[key] : undefined;
  const httpOnly = readOwnAttr("httpOnly");
  const secure = readOwnAttr("secure");
  const sameSite = readOwnAttr("sameSite");
  const path = readOwnAttr("path");
  const domain = readOwnAttr("domain");
  const maxAge = readOwnAttr("maxAge");
  const expires = readOwnAttr("expires");
  const partitioned = readOwnAttr("partitioned");
  for (const [key, flag] of Object.entries({ httpOnly, secure, partitioned })) {
    if (flag !== undefined && typeof flag !== "boolean") {
      throw invalidAttrs(`invalid ${key}`, `${key} must be a boolean if supplied`);
    }
  }
  if (sameSite !== undefined && sameSite !== "strict" && sameSite !== "lax" && sameSite !== "none") {
    throw invalidAttrs("invalid sameSite", 'sameSite is "strict", "lax", or "none"');
  }
  if (sameSite === "none" && secure !== true) {
    throw invalidAttrs("sameSite 'none' requires secure", "browsers reject SameSite=None without Secure; add secure: true or choose lax/strict");
  }
  if (partitioned === true && secure !== true) {
    throw invalidAttrs("partitioned requires secure", "browsers reject Partitioned without Secure; add secure: true");
  }
  if (path !== undefined && (typeof path !== "string" || !path.startsWith("/") || INVALID_PATH_CHAR_RE.test(path))) {
    throw invalidAttrs("invalid path", "path must start with / and contain only visible ASCII other than semicolon and backslash");
  }
  if (domain !== undefined && (typeof domain !== "string" || !isCookieDomain(domain))) {
    throw invalidAttrs("invalid domain", "domain must be a host of at most 253 ASCII characters, with non-empty labels of at most 63 letters, digits, or internal hyphens and an optional leading dot");
  }
  if (maxAge !== undefined && !Number.isSafeInteger(maxAge)) {
    throw invalidAttrs("invalid maxAge", "maxAge is a safe integer number of seconds (non-positive values expire the cookie)");
  }
  let expiresHeader: string | undefined;
  if (expires !== undefined) {
    try {
      const year = Date.prototype.getUTCFullYear.call(expires);
      if (year >= 1601 && year <= 9999) expiresHeader = Date.prototype.toUTCString.call(expires);
    } catch {
      throw invalidAttrs("invalid expires", "expires must be a valid Date");
    }
    if (expiresHeader === undefined) {
      throw invalidAttrs("invalid expires", "expires must be a valid Date with a UTC year from 1601 to 9999");
    }
  }
  const lowerName = name.toLowerCase();
  if (lowerName.startsWith("__secure-") && secure !== true) {
    throw invalidAttrs("__Secure- prefix requires secure", "set secure: true");
  }
  if (lowerName.startsWith("__host-") && (secure !== true || path !== "/" || domain !== undefined)) {
    throw invalidAttrs("invalid attributes for __Host- prefix", 'set secure: true and path: "/", and omit domain');
  }

  let out = `${name}=${value}`;
  if (maxAge !== undefined) out += `; Max-Age=${maxAge}`;
  if (expiresHeader !== undefined) out += `; Expires=${expiresHeader}`;
  if (domain !== undefined) out += `; Domain=${domain}`;
  if (path !== undefined) out += `; Path=${path}`;
  if (secure === true) out += "; Secure";
  if (httpOnly === true) out += "; HttpOnly";
  if (sameSite !== undefined) out += `; SameSite=${sameSite === "strict" ? "Strict" : sameSite === "lax" ? "Lax" : "None"}`;
  if (partitioned === true) out += "; Partitioned";
  return out;
}
