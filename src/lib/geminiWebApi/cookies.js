import { createHash } from "node:crypto";

// Cookie attributes that can appear when a full header is pasted from DevTools.
const ATTRIBUTE_NAMES = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "secure",
  "httponly",
  "samesite",
  "priority",
  "partitioned",
]);

// gemini-web-to-api validates these two before accepting a session.
export const REQUIRED_COOKIES = ["__Secure-1PSID", "__Secure-1PSIDTS"];

/**
 * Normalize a pasted Cookie header into `name=value; name2=value2`.
 * Accepts multi-line pastes and drops Set-Cookie attributes.
 */
export function normalizeCookieHeader(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/^\s*cookie\s*:\s*/i, "");
  const parts = cleaned
    .replace(/\r?\n/g, "; ")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);

  const cookies = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value) continue;
    if (ATTRIBUTE_NAMES.has(name.toLowerCase())) continue;
    cookies.push(`${name}=${value}`);
  }
  return cookies.join("; ");
}

export function cookieNames(cookieHeader) {
  return normalizeCookieHeader(cookieHeader)
    .split(";")
    .map((part) => part.slice(0, part.indexOf("=")).trim())
    .filter(Boolean);
}

export function fingerprintCookie(cookieHeader) {
  const normalized = normalizeCookieHeader(cookieHeader);
  if (!normalized) return "";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 8);
}

/**
 * Validate the pasted header for gemini-web-to-api.
 * @returns {{ ok: boolean, cookie: string, missing: string[], fingerprint: string }}
 */
export function parseGeminiCookie(raw) {
  const cookie = normalizeCookieHeader(raw);
  const names = new Set(cookieNames(cookie));
  const missing = REQUIRED_COOKIES.filter((name) => !names.has(name));
  return {
    ok: missing.length === 0,
    cookie,
    missing,
    fingerprint: fingerprintCookie(cookie),
  };
}

/**
 * Google account slot from the request URL: `/u/2/` → "2", none → "".
 */
export function normalizeAuthUser(value) {
  if (value === undefined || value === null) return "";
  const raw = String(value).trim();
  if (!raw) return "";
  const urlMatch = raw.match(/^\/?u\/(\d+)\/?$/i);
  if (urlMatch) return urlMatch[1];
  const digits = raw.match(/^(\d+)$/);
  return digits ? digits[1] : "";
}
