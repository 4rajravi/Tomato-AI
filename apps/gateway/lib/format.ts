/**
 * Formats rupees: 4 decimals below ₹1, 2 above.
 * @param n - Amount in rupees.
 * @returns e.g. "₹0.0123" or "₹45.10".
 */
export const inr = (n: number) => `₹${n < 1 ? n.toFixed(4) : n.toFixed(2)}`;
/**
 * Formats an amount stored as millionths of a rupee.
 * @param micro - Micro-rupees (number or numeric string from Postgres).
 * @returns The formatted rupees.
 */
export const inrMicro = (micro: number | string) => inr(Number(micro) / 1e6);
/**
 * Formats milliseconds.
 * @param n - Milliseconds, or null/undefined for no data.
 * @returns e.g. "120 ms", or "–".
 */
export const ms = (n: number | null | undefined) => (n === null || n === undefined ? "–" : `${n} ms`);
/**
 * Formats a fraction as a percentage.
 * @param n - A fraction, e.g. 0.05.
 * @returns e.g. "5.0%".
 */
export const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
/**
 * Formats how long ago a time was.
 * @param iso - A date or ISO string.
 * @returns e.g. "12s ago", "5m ago", "3h ago" or "2d ago".
 */
export const ago = (iso: string | Date) => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
/**
 * CSS classes for an HTTP status badge.
 * @param status - HTTP status.
 * @returns "pill bad" for 5xx, "pill warn" for 4xx, "pill ok" otherwise.
 */
export const statusPill = (status: number) => (status >= 500 ? "pill bad" : status >= 400 ? "pill warn" : "pill ok");
