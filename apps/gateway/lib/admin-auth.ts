import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

// Admin login: one shared password (ADMIN_PASSWORD). After login the browser
// holds a cookie with an HMAC of the password, so the password itself is never
// stored in the cookie, and changing ADMIN_PASSWORD logs everyone out.
// No ADMIN_PASSWORD set = the admin pages are switched off.

export const COOKIE = "tomato_admin";

/**
 * Both the stored and the typed password are normalised the same way: Unicode
 * NFC, outer spaces and line breaks trimmed, and one pair of wrapping quotes
 * removed. Values pasted into Vercel's env-var form often carry a trailing
 * newline or quotes, which made the right password fail.
 */
export function normalizePassword(p: string): string {
  let s = p.normalize("NFC").trim();
  if (s.length >= 2 && /^(["'`]).*\1$/s.test(s)) s = s.slice(1, -1).trim();
  return s;
}

function adminPassword(): string {
  return normalizePassword(process.env.ADMIN_PASSWORD ?? "");
}

export function adminEnabled(): boolean {
  return adminPassword().length > 0;
}

export function sessionToken(password = adminPassword()): string {
  return createHmac("sha256", password).update("tomato-admin-session").digest("base64url");
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function passwordMatches(input: string): boolean {
  return adminEnabled() && same(normalizePassword(input), adminPassword());
}

export async function isAdmin(): Promise<boolean> {
  if (!adminEnabled()) return false;
  const c = (await cookies()).get(COOKIE)?.value ?? "";
  return same(c, sessionToken());
}

/** For API routes: accepts the cookie or "Authorization: Bearer <ADMIN_PASSWORD>". */
export async function isAdminRequest(req: Request): Promise<boolean> {
  if (!adminEnabled()) return false;
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (bearer && passwordMatches(bearer)) return true;
  return isAdmin();
}

export async function requireAdmin(): Promise<void> {
  if (!(await isAdmin())) throw new Error("Not logged in.");
}
