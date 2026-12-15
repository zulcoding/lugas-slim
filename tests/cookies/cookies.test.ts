/**
 * Cookie primitive behavior tests (M9-002, ADR-0027).
 *
 * parseCookies: RFC 6265 §5.4 leniency — malformed input is skipped, never
 * thrown. cookie(): strict serialization with fail-closed diagnostics
 * (LUGAS_COOKIE_001/002) and multi-Set-Cookie composition through the typed
 * response helpers, verified over a real server.
 */
import { describe, expect, test } from "bun:test";
import { defineApp, json, route } from "../../src/index";
import { cookie, parseCookies, type CookieAttrs } from "../../src/core/cookies";
import { createTestServer } from "../../src/testing";

const sessionAttrs = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

describe("parseCookies", () => {
  test("parses simple pairs", () => {
    const req = new Request("https://x.test/", { headers: { cookie: "a=1; b=2" } });
    expect(parseCookies(req)).toEqual({ a: "1", b: "2" });
  });

  test("returns {} without a cookie header", () => {
    expect(parseCookies(new Request("https://x.test/"))).toEqual({});
  });

  test("returns a null-prototype dictionary with or without parsed cookies", () => {
    const missing = parseCookies(new Request("https://x.test/"));
    const empty = parseCookies(new Request("https://x.test/", { headers: { cookie: "" } }));
    const malformed = parseCookies(new Request("https://x.test/", { headers: { cookie: "; =discard; $reserved=skip; ==" } }));
    const populated = parseCookies(new Request("https://x.test/", { headers: { cookie: "a=1" } }));
    for (const cookies of [missing, empty, malformed, populated]) {
      expect(Object.getPrototypeOf(cookies)).toBeNull();
    }
    expect(Object.keys(missing)).toEqual([]);
    expect(Object.keys(empty)).toEqual([]);
    expect(Object.keys(malformed)).toEqual([]);
    expect(Object.hasOwn(populated, "a")).toBe(true);
    expect(populated["toString"]).toBeUndefined();
  });

  test("stores prototype-shaped names as own cookies, last-wins, without modifying Object.prototype", () => {
    const names = ["__proto__", "constructor", "prototype", "hasOwnProperty", "toString"];
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const header = names.map((name) => `${name}=first; ${name}=last`).join("; ");
    const cookies = parseCookies(new Request("https://x.test/", { headers: { cookie: header } }));
    expect(Object.getPrototypeOf(cookies)).toBeNull();
    for (const name of names) {
      expect(Object.hasOwn(cookies, name)).toBe(true);
      expect(cookies[name]).toBe("last");
    }
    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
  });

  test("preserves quoting and inner whitespace-free encoding", () => {
    const req = new Request("https://x.test/", { headers: { cookie: 'quoted="v"; encoded=a%20b' } });
    expect(parseCookies(req)).toEqual({ quoted: '"v"', encoded: "a%20b" });
  });

  test("last-wins on duplicated names (Lugas policy)", () => {
    const req = new Request("https://x.test/", { headers: { cookie: "a=1; a=2" } });
    expect(parseCookies(req)).toEqual({ a: "2" });
  });

  test("skips malformed pairs without throwing", () => {
    const req = new Request("https://x.test/", { headers: { cookie: "=novalue; ; lone; ok=1; $reserved=skip; ==" } });
    expect(parseCookies(req)).toEqual({ ok: "1", lone: "" });
  });

  test("valueless names parse to empty string", () => {
    const req = new Request("https://x.test/", { headers: { cookie: "flag" } });
    expect(parseCookies(req)).toEqual({ flag: "" });
  });
});

describe("cookie() serialization", () => {
  test("name=value alone", () => {
    expect(cookie("session", "abc")).toBe("session=abc");
  });

  test("all attributes in canonical order", () => {
    const out = cookie("s", "v", {
      maxAge: 3600,
      expires: new Date(Date.UTC(2027, 0, 2, 3, 4, 5)),
      domain: "example.com",
      path: "/app",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      partitioned: true,
    });
    expect(out).toBe("s=v; Max-Age=3600; Expires=Sat, 02 Jan 2027 03:04:05 GMT; Domain=example.com; Path=/app; Secure; HttpOnly; SameSite=Lax; Partitioned");
  });

  test("negative maxAge expires the cookie", () => {
    expect(cookie("gone", "x", { maxAge: -1 })).toBe("gone=x; Max-Age=-1");
  });

  test("quoted values pass through", () => {
    expect(cookie("q", '"quoted"')).toBe('q="quoted"');
  });

  test("percent-encoded values pass through", () => {
    expect(cookie("ok", encodeURIComponent("a b/é"))).toBe("ok=a%20b%2F%C3%A9");
  });

  test("accepts exactly RFC 6265 cookie-octets in quoted and unquoted values", () => {
    expect(cookie("ok", "")).toBe("ok=");
    expect(cookie("ok", '""')).toBe('ok=""');
    for (let code = 0; code <= 0x7f; code++) {
      const char = String.fromCharCode(code);
      const allowed = code >= 0x21 && code <= 0x7e && !['"', ",", ";", "\\"].includes(char);
      for (const value of [char, `"${char}"`]) {
        if (allowed) {
          expect(cookie("ok", value)).toBe(`ok=${value}`);
        } else {
          expect(() => cookie("ok", value)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_001" }));
        }
      }
    }
  });

  test("LUGAS_COOKIE_001 on invalid name tokens", () => {
    expect(() => cookie("bad name", "v")).toThrow();
    expect(() => cookie("semi;name", "v")).toThrow();
    expect(() => cookie("", "v")).toThrow();
    try {
      cookie("bad name", "v");
      expect.unreachable();
    } catch (err) {
      expect((err as { code?: string }).code).toBe("LUGAS_COOKIE_001");
    }
  });

  test("LUGAS_COOKIE_001 on invalid value tokens", () => {
    for (const value of ["has space", "semi;colon", "comma,", 'unbalanced"', "café", '"café"']) {
      expect(() => cookie("ok", value)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_001" }));
    }
  });

  test("LUGAS_COOKIE_002 on sameSite none without secure", () => {
    try {
      cookie("ok", "v", { sameSite: "none" });
      expect.unreachable();
    } catch (err) {
      expect((err as { code?: string }).code).toBe("LUGAS_COOKIE_002");
    }
    expect(cookie("ok", "v", { sameSite: "none", secure: true })).toBe("ok=v; Secure; SameSite=None");
  });

  test("LUGAS_COOKIE_002 on malformed attributes", () => {
    expect(() => cookie("ok", "v", { path: "" })).toThrow();
    expect(() => cookie("ok", "v", { domain: 5 as unknown as string })).toThrow();
    expect(() => cookie("ok", "v", { maxAge: 1.5 })).toThrow();
    expect(() => cookie("ok", "v", { maxAge: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => cookie("ok", "v", { expires: new Date("nope") })).toThrow();
    expect(() => cookie("ok", "v", { sameSite: "always" as unknown as "lax" })).toThrow();
    expect(() => cookie("ok", "v", null as unknown as undefined)).toThrow();
  });

  test.each(["app", "", "/; Secure", "/a\r\nX-Test: y", "/a\n", "/a b", "/a\t", "/a\0", "/a\x7f", "/a\\b", "/café"])(
    "LUGAS_COOKIE_002 on invalid path %j",
    (path) => {
      expect(() => cookie("ok", "v", { path })).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
    },
  );

  const longLabel = "a".repeat(63);
  const longHost = `${longLabel}.${longLabel}.${longLabel}.${"b".repeat(60)}`;

  test.each([
    "", "example.com; Secure", "example.com\r\nX-Test: y", "example.com\n", "example .com", "a\t.com", "a\0.com",
    "a\x7f.com", "foo_bar.com", "a..com", "..example.com", "example.com.", ".", "-a.com", "a-.com", "a.-b.com",
    "café.com", `${longLabel}a.com`, `.${longHost}b`,
  ])("LUGAS_COOKIE_002 on invalid domain %j", (domain) => {
    expect(() => cookie("ok", "v", { domain })).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
  });

  test("preserves valid paths, domains, and explicit false flags", () => {
    expect(cookie("ok", "v", { domain: ".A-1.Example.COM", path: "/a%20b/", secure: false, httpOnly: false, partitioned: false }))
      .toBe("ok=v; Domain=.A-1.Example.COM; Path=/a%20b/");
    expect(cookie("ok", "v", { domain: `.${longHost}` })).toBe(`ok=v; Domain=.${longHost}`);
    expect(cookie("ok", "v", { domain: `${longHost}b` })).toBe(`ok=v; Domain=${longHost}b`);
  });

  test("treats explicit undefined as omission for every recognized attribute", () => {
    const attrs = {
      httpOnly: undefined,
      secure: undefined,
      sameSite: undefined,
      path: undefined,
      domain: undefined,
      maxAge: undefined,
      expires: undefined,
      partitioned: undefined,
    };
    expect(cookie("ok", "v", attrs as unknown as CookieAttrs)).toBe("ok=v");
  });

  test("uses only own attributes for validation and serialization", () => {
    const attrs: CookieAttrs = Object.create({ secure: true, domain: "other.example", path: "/x" });
    expect(cookie("ok", "v", attrs)).toBe("ok=v");
    expect(() => cookie("__Secure-session", "v", attrs)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
    attrs.path = "/app";
    attrs.httpOnly = true;
    expect(cookie("ok", "v", attrs)).toBe("ok=v; Path=/app; HttpOnly");
    attrs.secure = true;
    attrs.path = "/";
    expect(cookie("__Host-session", "v", attrs)).toBe("__Host-session=v; Path=/; Secure; HttpOnly");
  });

  test("inherited secure does not satisfy SameSite=None or Partitioned", () => {
    const none: CookieAttrs = Object.create({ secure: true });
    none.sameSite = "none";
    expect(() => cookie("ok", "v", none)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
    const partitioned: CookieAttrs = Object.create({ secure: true });
    partitioned.partitioned = true;
    expect(() => cookie("ok", "v", partitioned)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
  });

  test("accepts own attributes on a null-prototype object, including non-enumerable attributes", () => {
    const attrs: CookieAttrs = Object.create(null);
    Object.defineProperty(attrs, "secure", { value: true });
    attrs.sameSite = "none";
    expect(cookie("ok", "v", attrs)).toBe("ok=v; Secure; SameSite=None");
  });

  test("reads an own getter once for validation and serialization", () => {
    let reads = 0;
    const attrs: CookieAttrs = {
      get secure() {
        reads++;
        return reads === 1;
      },
      sameSite: "none",
    };
    expect(cookie("ok", "v", attrs)).toBe("ok=v; Secure; SameSite=None");
    expect(reads).toBe(1);
  });

  test.each([
    ["non-string path", { path: 5 }],
    ["exponential maxAge", { maxAge: 1e21 }],
    ["unsafe integer maxAge", { maxAge: Number.MAX_SAFE_INTEGER + 1 }],
    ["negative unsafe integer maxAge", { maxAge: Number.MIN_SAFE_INTEGER - 1 }],
    ["expires year 1000", { expires: new Date(Date.UTC(1000, 0, 1)) }],
    ["expires year 1600", { expires: new Date(Date.UTC(1600, 11, 31, 23, 59, 59)) }],
    ["expires year above 9999", { expires: new Date(Date.UTC(10000, 0, 1)) }],
    ["non-Date expires", { expires: "Sat, 02 Jan 2027 03:04:05 GMT" }],
    ["non-boolean httpOnly", { httpOnly: "true" }],
    ["non-boolean secure", { secure: 1 }],
    ["non-boolean partitioned", { partitioned: null }],
    ["unknown attribute typo", { httponly: true }],
    ["unknown undefined attribute", { extra: undefined }],
    ["unknown prototype-shaped attribute", { constructor: true }],
    ["unknown symbol attribute", { [Symbol("secure")]: true }],
    ["unknown non-enumerable attribute", Object.defineProperty({}, "extra", { value: true })],
    ["array attributes", []],
    ["partitioned without secure", { partitioned: true }],
    ["partitioned with secure false", { partitioned: true, secure: false }],
  ] satisfies [string, unknown][])("LUGAS_COOKIE_002 on %s", (_case, attrs) => {
    expect(() => cookie("ok", "v", attrs as CookieAttrs)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
  });

  test("accepts safe maxAge and UTC year boundaries", () => {
    expect(cookie("ok", "v", { maxAge: Number.MAX_SAFE_INTEGER })).toBe("ok=v; Max-Age=9007199254740991");
    expect(cookie("ok", "v", { maxAge: Number.MIN_SAFE_INTEGER })).toBe("ok=v; Max-Age=-9007199254740991");
    expect(cookie("ok", "v", { expires: new Date(Date.UTC(1601, 0, 1)) })).toBe("ok=v; Expires=Mon, 01 Jan 1601 00:00:00 GMT");
    expect(cookie("ok", "v", { expires: new Date(Date.UTC(9999, 11, 31)) })).toBe("ok=v; Expires=Fri, 31 Dec 9999 00:00:00 GMT");
  });

  test("formats Expires with the intrinsic instead of Date overrides", () => {
    class CustomDate extends Date {
      override toUTCString(): string {
        return "custom subclass format";
      }
    }

    const instant = Date.UTC(2027, 0, 2, 3, 4, 5);
    const instance = new Date(instant);
    instance.toUTCString = () => "custom instance format";
    for (const expires of [instance, new CustomDate(instant)]) {
      expect(cookie("ok", "v", { expires })).toBe("ok=v; Expires=Sat, 02 Jan 2027 03:04:05 GMT");
    }
  });

  test.each([
    ["__Secure-session", {}],
    ["__sEcUrE-session", { secure: false }],
    ["__Host-session", { path: "/" }],
    ["__Host-session", { secure: true }],
    ["__hOsT-session", { secure: true, path: "/app" }],
    ["__HOST-session", { secure: true, path: "/", domain: "example.com" }],
  ] satisfies [string, CookieAttrs][])("LUGAS_COOKIE_002 on invalid %s attributes %j", (name, attrs) => {
    expect(() => cookie(name, "v", attrs)).toThrow(expect.objectContaining({ code: "LUGAS_COOKIE_002" }));
  });

  test("preserves the name casing of valid prefixed cookies", () => {
    expect(cookie("__sEcUrE-session", "tok", { secure: true })).toBe("__sEcUrE-session=tok; Secure");
    expect(cookie("__hOsT-session", "tok", { secure: true, path: "/" })).toBe("__hOsT-session=tok; Path=/; Secure");
  });

  test("accepts __Host- with an explicitly undefined domain", () => {
    const attrs = { ...sessionAttrs, domain: undefined };
    expect(cookie("__Host-session", "tok", attrs as unknown as CookieAttrs))
      .toBe("__Host-session=tok; Path=/; Secure; HttpOnly; SameSite=Lax");
  });

  test("serializes the host-only session recipe through json()", () => {
    const entry = cookie("__Host-session", "tok", sessionAttrs);
    expect(entry).toBe("__Host-session=tok; Path=/; Secure; HttpOnly; SameSite=Lax");
    expect(entry).not.toContain("Domain=");
    const response = json(200, { ok: true }, { headers: [["set-cookie", entry]] });
    expect(response.headers.getSetCookie()).toEqual([entry]);
  });

  test("deletes a host-only session cookie with the same attributes and maxAge zero", () => {
    expect(cookie("__Host-session", "", { ...sessionAttrs, maxAge: 0 }))
      .toBe("__Host-session=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax");
  });
});

describe("composition with typed response helpers (real server)", () => {
  test("multiple Set-Cookie headers survive through json()", async () => {
    const app = defineApp({
      routes: {
        "/login": {
          POST: route({
            handler: () =>
              json(200, { ok: true }, {
                headers: [
                  ["set-cookie", cookie("session", "tok", { httpOnly: true, sameSite: "lax", path: "/" })],
                  ["set-cookie", cookie("theme", "dark", { path: "/" })],
                ] as [string, string][],
              }),
          }),
        },
      },
    });
    const server = createTestServer(app);
    try {
      const res = await server.fetch("/login", { method: "POST" });
      expect(res.status).toBe(200);
      const set = res.headers.getSetCookie();
      expect(set).toHaveLength(2);
      expect(set[0]).toBe("session=tok; Path=/; HttpOnly; SameSite=Lax");
      expect(set[1]).toBe("theme=dark; Path=/");
    } finally {
      await server.stop();
    }
  });

  test("guard reads cookies with parseCookies and enriches context", async () => {
    const { guard } = await import("../../src/index");
    const sessionGuard = guard({
      name: "session",
      handler: ({ request }) => {
        const cookies = parseCookies(request);
        const token = cookies["session"];
        return token ? { sessionToken: token } : json(401, { error: "no session" });
      },
    });
    const app = defineApp({
      routes: {
        "/me": {
          GET: route({
            before: [sessionGuard],
            handler: (ctx) => json(200, { token: ctx.sessionToken }),
          }),
        },
      },
    });
    const server = createTestServer(app);
    try {
      const ok = await server.fetch("/me", { headers: { cookie: "session=tok123; other=1" } });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ token: "tok123" });

      const denied = await server.fetch("/me");
      expect(denied.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});
