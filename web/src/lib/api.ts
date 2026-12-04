import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export interface Side { key: string; name: string; org: string; total: number; bettors: number; mult: number; score: number }
export interface Market {
  id: number; pubkey: string; phase: "open" | "grading" | "settled" | "void"; main: boolean; a: Side; b: Side; pool: number;
  commitment: string; openTs: number; lockTs: number; taskCount: number; status: number; winner: number; fee: number; feeBps: number;
  settledTs: number; paidOut: number; runState: string; runError: string | null; settleSig: string | null; createSig: string | null; seed: string | null; salt: string | null;
  priceA: number; duration: number; lane: string; endsTs: number; timeA: number; timeB: number; closed: boolean; closeSig: string | null;
  /** "token" = holder duel: amounts are token base units, winners share `prize` lamports, losing tokens are burned */
  currency: "sol" | "token"; prize: number; burn: number; burnSig: string | null;
}
export interface Record_ { key: string; name: string; org: string; duels: number; wins: number; losses: number; draws: number; winRate: number | null; avgSolved: number | null; solvedRate: number | null; passRate: Record<string, number | null>; avgLatencyMs: number | null; last: string[] }
export interface Round { a: number; b: number; kind: string; n: number }
export interface Stats { todayPool: number; todayDuels: number; walletsToday: number; settled: number; volume: number; paidOut: number; feeBps: number }
export interface LaneInfo { key: string; label: string; minutes: number; tasks: number }
export interface LiveTask { id: string; kind: string; title: string; a: "pass" | "fail" | "slow" | "api" | "wait"; b: "pass" | "fail" | "slow" | "api" | "wait" }
export interface LaneResult { id: number; a: string; b: string; winner: number; scoreA: number; scoreB: number; lockTs: number; pool: number }
export interface LaneView { lanes: LaneInfo[]; lane: string; trading: Market | null; next: Market | null; live: Market | null; liveTasks: LiveTask[] | null; tape: { a: Record_; b: Record_ } | null; results: LaneResult[]; stats: Stats }
export interface Activity { id: number; marketId: number; user: string; side: number; amount: number; currency?: "sol" | "token"; ts: number; model: string }
export interface Holder { user: string; amount: number }
export interface SeriesItem { id: number; lockTs: number; endsTs: number; phase: Market["phase"]; winner: string | null }
export interface CommentRow { id: number; user: string; body: string; ts: number; holdA: number; holdB: number }
export interface MarketDetail { market: Market; history: { ts: number; a: number; b: number }[]; activity: Activity[]; scorecard: Round[] | null; tape: { a: Record_; b: Record_ }; createSig: string | null; settleSig: string | null;
  holders: { a: Holder[]; b: Holder[] }; series: { lane: string | null; items: SeriesItem[]; current: number }; commentCount: number }
export interface RewardsConfig { enabled: boolean; referral: { directPct: number; indirectPct: number; windowDays: number; minReferrerVolumeSol: number }; payout: { hourUtc: number; minSol: number; keepSol: number; perTx: number } }
export interface RewardsView {
  config: RewardsConfig; referrer: { wallet: string; since: number; until: number } | null; canJoin: boolean;
  lifetimeVolume: number; referrerEligible: boolean;
  earned: { ref1: number; ref2: number }; pending: number; paid: number;
  referrals: { wallet: string; since: number; active: boolean; earned: number }[]; indirectCount: number;
  payouts: { id: number; ts: number; sig: string; status: string; lamports: number }[];
  recent: { marketId: number; kind: "ref1" | "ref2"; source: string; lamports: number; ts: number; sent: number }[];
  nextPayoutTs: number;
}
export interface TaskRow { id: string; kind: string; title: string; prompt: string; a: TaskResult | null; b: TaskResult | null }
export interface TaskResult { passed: boolean; detail: string; output: string; extracted: string; latencyMs: number; apiError: string | null }
export interface TokenConfig { mint: string; program: string; decimals: number; poolAccount: string; minBet: number; prizeSol: number; symbol: string }
export interface SiteConfig { cluster: string; pool: string; feeBps: number; minBet: number; paused: boolean; treasury: string; tokenCa?: string; token?: TokenConfig | null; models: { key: string; name: string; org: string }[] }
export interface PortfolioRow { market: Market; amountA: number; amountB: number; stake: number; payout: number | null; claimed: boolean; onchain: boolean; claimSig: string | null; pnl: number | null; potentialA: number; potentialB: number }
export interface ProfileDuel { id: number; lane: string; ts: number; currency: "sol" | "token"; opponent: string; opponentKey: string; opponentOrg: string; mine: number; theirs: number; tasks: number; result: "W" | "L" | "D" }
export interface ModelProfile { key: string; name: string; org: string; id: string; inPrice: number | null; outPrice: number | null; context: number | null; reasoning: boolean; status: string; probeLatencyMs: number | null; record: Record_; week: Record_; duels: ProfileDuel[] }
export interface LongOption { key: string; name: string; org: string; total: number; bettors: number; price: number; mult: number; wins: number; losses: number }
export interface LongMarket { id: number; title: string; phase: "open" | "running" | "settled" | "void"; openTs: number; lockTs: number; endTs: number; status: number; winner: number; pool: number; fee: number; feeBps: number; createSig: string | null; settleSig: string | null; note: string | null; options: LongOption[]; mine: { option: number; amount: number; payout: number | null; claimed: number; claim_sig: string | null }[] }
export interface LeaderRow { user: string; volume: number; pnl: number; bets: number; wins: number; losses: number }

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(`/api${path}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error ?? `HTTP ${r.status}`);
  return r.json();
}

// ---- live updates: one shared EventSource bumps a version number ----
let version = 0;
const subs = new Set<() => void>();
let es: EventSource | null = null;
let timer: number | undefined;
function ensureStream() {
  if (es || typeof EventSource === "undefined") return;
  es = new EventSource("/api/stream");
  es.onmessage = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => { version++; subs.forEach((f) => f()); }, 400);
  };
}
export function bump() { version++; subs.forEach((f) => f()); }
export function useLiveVersion() {
  ensureStream();
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => version);
}

/** Fetch + refetch whenever the server says something changed. */
export function useLive<T>(path: string | null, deps: unknown[] = []) {
  const v = useLiveVersion();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    get<T>(path).then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError(String(e.message ?? e)));
    first.current = false;
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, v, ...deps]);
  return { data, error, loading: !data && !error };
}

export function useNow(intervalMs = 1000) {
  const [t, setT] = useState(() => Date.now() / 1000);
  useEffect(() => { const i = setInterval(() => setT(Date.now() / 1000), intervalMs); return () => clearInterval(i); }, [intervalMs]);
  return t;
}
