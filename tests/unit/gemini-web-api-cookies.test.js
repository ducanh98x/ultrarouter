import { describe, expect, it } from "vitest";
import {
  fingerprintCookie,
  normalizeAuthUser,
  normalizeCookieHeader,
  parseGeminiCookie,
} from "@/lib/geminiWebApi/cookies";

const COOKIE =
  "SID=abc; HSID=def; __Secure-1PSID=g.a000; __Secure-1PSIDTS=sidts-1; NID=nid";

describe("gemini-web-api cookies", () => {
  it("normalizes a pasted header and drops Set-Cookie attributes", () => {
    const raw = `SID=abc; Path=/; Domain=.google.com; __Secure-1PSID=g.a000;\r\n__Secure-1PSIDTS=sidts-1; Secure; HttpOnly`;
    expect(normalizeCookieHeader(raw)).toBe(
      "SID=abc; __Secure-1PSID=g.a000; __Secure-1PSIDTS=sidts-1"
    );
  });

  it("requires both session cookies", () => {
    expect(parseGeminiCookie(COOKIE)).toMatchObject({ ok: true, missing: [] });
    const missing = parseGeminiCookie("SID=abc; __Secure-1PSID=g.a000");
    expect(missing.ok).toBe(false);
    expect(missing.missing).toEqual(["__Secure-1PSIDTS"]);
  });

  it("rejects an empty or garbage paste", () => {
    expect(parseGeminiCookie("")).toMatchObject({ ok: false, cookie: "" });
    expect(parseGeminiCookie("not-a-cookie").cookie).toBe("");
  });

  it("keeps unknown cookies and the order", () => {
    const parsed = parseGeminiCookie(COOKIE);
    expect(parsed.cookie).toContain("SID=abc");
    expect(parsed.cookie).toContain("NID=nid");
  });

  it("accepts a pasted Cookie: header prefix", () => {
    const parsed = parseGeminiCookie(
      "Cookie: SID=abc; __Secure-1PSID=g.a000; __Secure-1PSIDTS=sidts-1"
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.cookie.startsWith("SID=abc")).toBe(true);
  });

  it("produces a stable short fingerprint", () => {
    const first = fingerprintCookie(COOKIE);
    expect(first).toHaveLength(8);
    expect(fingerprintCookie(COOKIE)).toBe(first);
    expect(fingerprintCookie(`${COOKIE}; EXTRA=1`)).not.toBe(first);
  });

  it("normalizes the account slot", () => {
    expect(normalizeAuthUser("2")).toBe("2");
    expect(normalizeAuthUser("/u/2/")).toBe("2");
    expect(normalizeAuthUser("u/12")).toBe("12");
    expect(normalizeAuthUser("")).toBe("");
    expect(normalizeAuthUser("abc")).toBe("");
  });
});
