import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

// Admin login: one shared password (ADMIN_PASSWORD). After login the browser
// holds a cookie with an HMAC of the password, so the password itself is never
// stored in the cookie, and changing ADMIN_PASSWORD logs everyone out.
// No ADMIN_PASSWORD set = the admin pages are switched off.

export const COOKIE = "tomato_admin";

/**
 * Normalises a password the same way on both sides: Unicode NFC, outer spaces and line breaks trimmed,
 * and one pair of wrapping quotes removed. Stops copy-paste differences from rejecting the right password.
 * @param p - The password as typed or as stored.
 * @returns The normalised password.
 */
export function normalizePassword(p: string): string {
  let s = p.normalize("NFC").trim();
  if (s.length >= 2 && /^(["'`]).*\1$/s.test(s)) s = s.slice(1, -1).trim();
  return s;
}

/**
 * The admin password from ADMIN_PASSWORD, normalised.
 * @returns The password, or "" when not set.
 */
function adminPassword(): string {
  return normalizePassword(process.env.ADMIN_PASSWORD ?? "");
}

/**
 * Whether the admin pages are switched on.
 * @returns true when ADMIN_PASSWORD is set.
 */
export function adminEnabled(): boolean {
  return adminPassword().length > 0;
}

/**
 * The value of the admin session cookie: an HMAC of the password, so the password itself is never in the cookie.
 * Changing the password logs everyone out.
 * @param password - The normalised admin password.
 * @returns The token.
 */
export function sessionToken(password = adminPassword()): string {
  return createHmac("sha256", password).update("tomato-admin-session").digest("base64url");
}

/**
 * Compares two strings in constant time, so timing does not leak how much matched.
 * @param a - First string.
 * @param b - Second string.
 * @returns true if they are equal.
 */
function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Checks a typed password against ADMIN_PASSWORD.
 * @param input - What the user typed.
 * @returns true if it matches (always false when admin is off).
 */
export function passwordMatches(input: string): boolean {
  return adminEnabled() && same(normalizePassword(input), adminPassword());
}

/**
 * Checks the admin session cookie on the current request (server components and actions).
 * @returns true if the cookie is valid.
 */
export async function isAdmin(): Promise<boolean> {
  if (!adminEnabled()) return false;
  const c = (await cookies()).get(COOKIE)?.value ?? "";
  return same(c, sessionToken());
}

/**
 * For API routes: accepts the admin cookie or "Authorization: Bearer <ADMIN_PASSWORD>".
 * @param req - The request.
 * @returns true if either is valid.
 */
export async function isAdminRequest(req: Request): Promise<boolean> {
  if (!adminEnabled()) return false;
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (bearer && passwordMatches(bearer)) return true;
  return isAdmin();
}

/**
 * Stops a server action when the user is not logged in.
 * @returns Nothing.
 * @throws Error "Not logged in." without a valid cookie.
 */
export async function requireAdmin(): Promise<void> {
  if (!(await isAdmin())) throw new Error("Not logged in.");
}
