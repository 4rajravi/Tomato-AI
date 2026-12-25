export const inr = (n: number) => `₹${n < 1 ? n.toFixed(4) : n.toFixed(2)}`;
/** Money is stored as millionths of a rupee (integers); this formats it. */
export const inrMicro = (micro: number | string) => inr(Number(micro) / 1e6);
export const ms = (n: number | null | undefined) => (n === null || n === undefined ? "–" : `${n} ms`);
export const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
export const ago = (iso: string | Date) => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
export const statusPill = (status: number) => (status >= 500 ? "pill bad" : status >= 400 ? "pill warn" : "pill ok");
