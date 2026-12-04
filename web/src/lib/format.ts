export const LAMPORTS = 1_000_000_000;
export const sol = (lamports: number, dp = 2) => {
  const v = lamports / LAMPORTS;
  if (v >= 10_000) return `${(v / 1000).toFixed(1)}K`;
  return v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
};
/** Holder-duel token amounts: base units (6 decimals) shown as 12.5K / 1.20M. */
export const TOKEN_UNIT = 1_000_000;
export const tok = (units: number) => {
  const v = units / TOKEN_UNIT;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
};
export const TOKEN_LABEL = "$BLINDBENCH";
/** An amount in the duel's own currency, with its unit. */
export const amt = (m: { currency?: string } | null | undefined, v: number, dp = 2) => (m?.currency === "token" ? `${tok(v)} ${TOKEN_LABEL}` : `${sol(v, dp)} SOL`);
export const mult = (x: number) => (x > 0 && Number.isFinite(x) ? `${x.toFixed(2)}x` : "—");
export const pct = (x: number | null | undefined, dp = 0) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(dp)}%`);
export const short = (a: string, n = 4) => (a.length > 2 * n + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a);
export const timeLocal = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const dateLocal = (ts: number) => new Date(ts * 1000).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
export function countdown(secs: number) {
  if (secs <= 0) return "00:00:00";
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = Math.floor(secs % 60);
  return (h ? [h, m, s] : [m, s]).map((x) => String(x).padStart(2, "0")).join(":");
}
export const ago = (ts: number) => {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
export const KIND_LABEL: Record<string, string> = { code: "code", math: "math", logic: "logic", sql: "SQL", parsing: "parse", mixed: "mixed" };
export const cents = (p: number) => `${Math.round(Math.min(0.99, Math.max(0.01, p)) * 100)}¢`;
