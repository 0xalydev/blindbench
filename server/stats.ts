// Read models for the website (fight card, records, leaderboard, portfolio).
import { db, now, type MarketRow, type PositionRow, type ResultRow } from "./db.ts";
import { env, lanesConfig, laneByMinutes, modelByKey, models } from "./env.ts";
import { multiplier, SIDE_A, SIDE_B, STATUS } from "../shared/protocol.ts";
import { generateTasks } from "../shared/tasks.ts";
import { decideWinner } from "../shared/protocol.ts";
import { fromHex } from "../shared/protocol.ts";

export const LAMPORTS = 1_000_000_000;
const DAY = 86400;

export function phase(m: MarketRow): "open" | "grading" | "settled" | "void" {
  if (m.status === STATUS.SETTLED) return "settled";
  if (m.status === STATUS.VOIDED) return "void";
  return now() >= m.lock_ts ? "grading" : "open";
}

function feeBps() {
  const v = db.prepare("SELECT v FROM kv WHERE k = 'fee_bps'").get() as { v: string } | undefined;
  return v ? Number(v.v) : env.feeBps;
}

export function publicMarket(m: MarketRow) {
  const fb = feeBps();
  const ma = modelByKey(m.model_a), mb = modelByKey(m.model_b);
  const revealed = now() >= m.lock_ts || m.status !== STATUS.OPEN;
  return {
    id: m.id, pubkey: m.pubkey, phase: phase(m), main: !!m.main,
    a: { key: m.model_a, name: ma?.name ?? m.model_a, org: ma?.org ?? "", total: m.total_a, bettors: m.bettors_a, mult: multiplier(BigInt(Math.round(m.total_a)), BigInt(Math.round(m.total_b)), SIDE_A, fb), score: m.score_a },
    b: { key: m.model_b, name: mb?.name ?? m.model_b, org: mb?.org ?? "", total: m.total_b, bettors: m.bettors_b, mult: multiplier(BigInt(Math.round(m.total_a)), BigInt(Math.round(m.total_b)), SIDE_B, fb), score: m.score_b },
    pool: m.total_a + m.total_b, commitment: m.commitment, openTs: m.open_ts, lockTs: m.lock_ts, taskCount: m.task_count,
    priceA: m.total_a + m.total_b ? m.total_a / (m.total_a + m.total_b) : 0.5,
    duration: m.duration, lane: m.lane ?? laneByMinutes(m.duration)?.key ?? `${m.duration}m`, endsTs: m.lock_ts + m.duration * 60,
    timeA: m.time_a, timeB: m.time_b, closed: !!m.closed, closeSig: m.close_sig,
    status: m.status, winner: m.winner, fee: m.fee, feeBps: fb, settledTs: m.settled_ts, paidOut: m.paid_out,
    runState: m.run_state, runError: m.run_error, settleSig: m.settle_sig, createSig: m.create_sig,
    seed: revealed ? m.seed : null, salt: revealed ? m.salt : null,
    // holder duels: amounts are token base units, winners share `prize` lamports, the losing side's tokens are burned
    currency: (m.currency ?? "sol") as "sol" | "token", prize: m.prize ?? 0, burn: m.burn ?? 0, burnSig: m.burn_sig ?? null,
  };
}

const marketsWhere = (where: string, ...args: unknown[]) => db.prepare(`SELECT * FROM markets WHERE onchain = 1 AND ${where}`).all(...args) as MarketRow[];

export function listMarkets(filter: string) {
  const t = now();
  let rows: MarketRow[];
  if (filter === "open") rows = marketsWhere("status = 0 AND lock_ts > ? ORDER BY lock_ts ASC", t);
  else if (filter === "grading") rows = marketsWhere("status = 0 AND lock_ts <= ? ORDER BY lock_ts DESC", t);
  else if (filter === "settled") rows = marketsWhere("status = 1 ORDER BY settled_ts DESC LIMIT 200");
  else if (filter === "void") rows = marketsWhere("status = 2 ORDER BY settled_ts DESC LIMIT 200");
  else rows = marketsWhere("1=1 ORDER BY id DESC LIMIT 300");
  return rows.map(publicMarket);
}

/** Per-model record: duels, W/L/D, win rate, average solved, pass rate per task type, speed, last results. */
export function modelRecord(key: string, sinceTs = 0) {
  const duels = marketsWhere("(model_a = ? OR model_b = ?) AND status != 0 AND settled_ts >= ? ORDER BY settled_ts DESC", key, key, sinceTs);
  let w = 0, l = 0, d = 0, solved = 0, graded = 0, asked = 0;
  const last: string[] = [];
  for (const m of duels) {
    const side = m.model_a === key ? SIDE_A : SIDE_B;
    const mine = side === SIDE_A ? m.score_a : m.score_b, theirs = side === SIDE_A ? m.score_b : m.score_a;
    const hasScore = m.score_a + m.score_b > 0;
    if (!hasScore) continue; // voided before grading
    graded++; solved += mine; asked += m.task_count;
    const w_ = decideWinner(m.score_a, m.score_b, m.time_a, m.time_b);
    const r = w_ === 0 ? "D" : w_ === side ? "W" : "L";
    if (r === "W") w++; else if (r === "L") l++; else d++;
    if (last.length < 5) last.push(r);
  }
  const res = db.prepare(`SELECT r.kind, r.passed, r.latency_ms FROM results r JOIN markets m ON m.id = r.market_id
    WHERE ((m.model_a = ? AND r.side = 1) OR (m.model_b = ? AND r.side = 2)) AND r.api_error IS NULL AND m.lock_ts >= ?`).all(key, key, sinceTs) as Pick<ResultRow, "kind" | "passed" | "latency_ms">[];
  const byKind: Record<string, { n: number; pass: number }> = {};
  let lat = 0;
  for (const r of res) { (byKind[r.kind] ??= { n: 0, pass: 0 }).n++; if (r.passed) byKind[r.kind].pass++; lat += r.latency_ms; }
  const info = modelByKey(key);
  return {
    key, name: info?.name ?? key, org: info?.org ?? "",
    duels: graded, wins: w, losses: l, draws: d, winRate: graded ? w / graded : null,
    avgSolved: graded ? solved / graded : null,
    solvedRate: asked ? solved / asked : null,
    passRate: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.n ? v.pass / v.n : null])),
    avgLatencyMs: res.length ? lat / res.length : null,
    last,
  };
}

export function allRecords(days: number | null) {
  const since = days ? now() - days * DAY : 0;
  return models().map((m) => modelRecord(m.key, since)).sort((x, y) => (y.winRate ?? -1) - (x.winRate ?? -1) || y.duels - x.duels);
}

export function taskBreakdown(m: MarketRow) {
  if (!m.seed || (now() < m.lock_ts && m.status === STATUS.OPEN)) return null;
  const tasks = generateTasks(fromHex(m.seed), m.task_count);
  const rows = db.prepare("SELECT * FROM results WHERE market_id = ?").all(m.id) as ResultRow[];
  const get = (id: string, side: number) => rows.find((r) => r.task_id === id && r.side === side);
  return tasks.map((t) => {
    const ra = get(t.id, SIDE_A), rb = get(t.id, SIDE_B);
    const pub = (r?: ResultRow) => r ? { passed: !!r.passed, detail: r.detail, output: r.output, extracted: r.extracted, latencyMs: r.latency_ms, apiError: r.api_error } : null;
    return { id: t.id, kind: t.kind, title: t.title, prompt: t.prompt, a: pub(ra), b: pub(rb) };
  });
}

/** Scorecard by task type (code, math, logic, SQL, parsing): tasks passed by each side. */
export function scorecard(m: MarketRow) {
  const b = taskBreakdown(m);
  if (!b) return null;
  return (["code", "math", "logic", "sql", "parsing"] as const).map((kind) => {
    const r = b.filter((x) => x.kind === kind);
    return { kind, n: r.length, a: r.filter((x) => x.a?.passed).length, b: r.filter((x) => x.b?.passed).length };
  });
}

/** Polymarket-style lane view: market taking bets, duel running live, recent results. */
export function laneView(laneKey: string) {
  const cfg = lanesConfig();
  const lane = cfg.lanes.find((l) => l.key === laneKey) ?? cfg.lanes[0];
  const t = now();
  const where = (cond: string, order: string, lim: number, ...args: unknown[]) =>
    db.prepare(`SELECT * FROM markets WHERE onchain = 1 AND (lane = ? OR (lane IS NULL AND duration = ?)) AND ${cond} ORDER BY ${order} LIMIT ${lim}`).all(lane?.key ?? "", lane?.minutes ?? 0, ...args) as MarketRow[];
  const upcoming = where("status = 0 AND lock_ts > ?", "lock_ts ASC", 2, t);
  const trading = upcoming[0] ?? null;
  const live = where("lock_ts <= ?", "lock_ts DESC", 1, t)[0] ?? null;
  const results = where("status != 0", "lock_ts DESC", 30);
  let liveTasks = null;
  if (live) {
    const rows = db.prepare("SELECT task_id, side, kind, passed, timed_out, api_error, latency_ms FROM results WHERE market_id = ?").all(live.id) as Pick<ResultRow, "task_id" | "side" | "kind" | "passed" | "timed_out" | "api_error" | "latency_ms">[];
    const ids = live.seed ? generateTasks(fromHex(live.seed), live.task_count).map((x) => ({ id: x.id, kind: x.kind, title: x.title })) : [];
    const st = (id: string, side: number) => { const r = rows.find((x) => x.task_id === id && x.side === side); return r ? (r.passed ? "pass" : r.api_error ? "api" : r.timed_out ? "slow" : "fail") : "wait"; };
    liveTasks = ids.map((x) => ({ ...x, a: st(x.id, 1), b: st(x.id, 2) }));
  }
  return {
    lanes: cfg.lanes.map((l) => ({ key: l.key, label: l.label, minutes: l.minutes, tasks: l.tasks })),
    lane: lane?.key,
    trading: trading ? publicMarket(trading) : null,
    next: upcoming[1] ? publicMarket(upcoming[1]) : null,
    live: live ? publicMarket(live) : null,
    liveTasks,
    tape: trading ? { a: modelRecord(trading.model_a, t - 30 * DAY), b: modelRecord(trading.model_b, t - 30 * DAY) } : null,
    results: results.map((m) => ({ id: m.id, a: modelByKey(m.model_a)?.name ?? m.model_a, b: modelByKey(m.model_b)?.name ?? m.model_b, winner: m.status === STATUS.SETTLED ? m.winner : 0, scoreA: m.score_a, scoreB: m.score_b, lockTs: m.lock_ts, pool: m.total_a + m.total_b })),
    stats: siteStats(),
  };
}

export function siteStats() {
  const dayStart = Math.floor(now() / DAY) * DAY;
  const today = db.prepare("SELECT COALESCE(SUM(CASE WHEN currency != 'token' THEN total_a + total_b ELSE 0 END), 0) AS pool, COUNT(*) AS n FROM markets WHERE onchain = 1 AND lock_ts >= ? AND lock_ts < ?").get(dayStart, dayStart + DAY) as { pool: number; n: number };
  const wallets = db.prepare("SELECT COUNT(DISTINCT user) AS n FROM activity WHERE ts >= ?").get(dayStart) as { n: number };
  const settled = db.prepare("SELECT COUNT(*) AS n FROM markets WHERE status = 1").get() as { n: number };
  const volume = db.prepare("SELECT COALESCE(SUM(total_a + total_b), 0) AS v FROM markets WHERE onchain = 1 AND currency != 'token'").get() as { v: number };
  const burned = db.prepare("SELECT COALESCE(SUM(burn), 0) AS v FROM markets WHERE burn_sig IS NOT NULL").get() as { v: number };
  const prizes = db.prepare("SELECT COALESCE(SUM(prize), 0) AS v FROM positions WHERE prize_sig IS NOT NULL").get() as { v: number };
  const paid = db.prepare("SELECT COALESCE(SUM(paid_out), 0) AS v FROM markets WHERE currency != 'token'").get() as { v: number };
  return { todayPool: today.pool, todayDuels: today.n, walletsToday: wallets.n, settled: settled.n, volume: volume.v, paidOut: paid.v, feeBps: feeBps(), tokensBurned: burned.v, holderPrizes: prizes.v };
}

export function leaderboard(days: number | null) {
  const since = days ? now() - days * DAY : 0;
  const rows = db.prepare(`SELECT p.user, p.amount_a, p.amount_b, p.payout, m.status, m.winner FROM positions p JOIN markets m ON m.id = p.market_id
    WHERE m.status != 0 AND m.settled_ts >= ? AND m.currency != 'token'`).all(since) as (PositionRow & { status: number; winner: number })[];
  const by = new Map<string, { user: string; volume: number; pnl: number; bets: number; wins: number; losses: number }>();
  for (const r of rows) {
    const e = by.get(r.user) ?? { user: r.user, volume: 0, pnl: 0, bets: 0, wins: 0, losses: 0 };
    const stake = r.amount_a + r.amount_b;
    e.volume += stake; e.bets++;
    if (r.status === STATUS.SETTLED) {
      const pnl = (r.payout ?? 0) - stake;
      e.pnl += pnl;
      if (pnl > 0) e.wins++; else if (pnl < 0) e.losses++;
    }
    by.set(r.user, e);
  }
  return [...by.values()].sort((a, b) => b.pnl - a.pnl).slice(0, 100);
}

export function portfolio(user: string) {
  const rows = db.prepare(`SELECT p.*, m.* , p.open AS p_open FROM positions p JOIN markets m ON m.id = p.market_id WHERE p.user = ? ORDER BY m.lock_ts DESC`).all(user) as (PositionRow & MarketRow & { p_open: number })[];
  return rows.map((r) => {
    const m = publicMarket(r);
    const stake = r.amount_a + r.amount_b;
    const fb = m.feeBps;
    // if still open: what each side would pay right now
    const potA = r.total_a ? Math.floor((r.amount_a * (r.total_a + r.total_b) * (1 - fb / 10000)) / r.total_a) : 0;
    const potB = r.total_b ? Math.floor((r.amount_b * (r.total_a + r.total_b) * (1 - fb / 10000)) / r.total_b) : 0;
    const token = m.currency === "token";
    return {
      market: m, amountA: r.amount_a, amountB: r.amount_b, stake, payout: r.payout, claimed: !!r.claimed, onchain: !!r.p_open, claimSig: r.claim_sig,
      pnl: r.payout === null ? null : r.payout - stake,
      potentialA: token ? r.amount_a : potA, potentialB: token ? r.amount_b : potB,
      prize: (r as any).prize ?? 0, prizeSig: (r as any).prize_sig ?? null,
    };
  });
}

export function activity(marketId?: number, limit = 40) {
  const rows = marketId === undefined
    ? db.prepare("SELECT a.*, m.model_a, m.model_b, m.currency FROM activity a JOIN markets m ON m.id = a.market_id ORDER BY a.ts DESC, a.id DESC LIMIT ?").all(limit)
    : db.prepare("SELECT a.*, m.model_a, m.model_b, m.currency FROM activity a JOIN markets m ON m.id = a.market_id WHERE a.market_id = ? ORDER BY a.ts DESC, a.id DESC LIMIT ?").all(marketId, limit);
  return (rows as any[]).map((r) => ({ id: r.id, marketId: r.market_id, user: r.user, side: r.side, amount: r.amount, currency: r.currency ?? "sol", ts: r.ts, model: modelByKey(r.side === 1 ? r.model_a : r.model_b)?.name ?? (r.side === 1 ? r.model_a : r.model_b) }));
}

export function poolHistory(marketId: number) {
  return db.prepare("SELECT ts, total_a AS a, total_b AS b FROM snapshots WHERE market_id = ? ORDER BY ts ASC").all(marketId);
}

/** One model's page: who it is, its record (all time + 7 days), pass rate by task type, health and its last 30 graded duels. */
export function modelProfile(key: string) {
  const info = modelByKey(key);
  if (!info) return null;
  const duels = marketsWhere("(model_a = ? OR model_b = ?) AND status != 0 AND score_a + score_b > 0 ORDER BY settled_ts DESC LIMIT 30", key, key).map((m) => {
    const side = m.model_a === key ? SIDE_A : SIDE_B;
    const opp = side === SIDE_A ? m.model_b : m.model_a;
    const w = decideWinner(m.score_a, m.score_b, m.time_a, m.time_b);
    return {
      id: m.id, lane: m.lane, ts: m.settled_ts, currency: m.currency ?? "sol",
      opponent: modelByKey(opp)?.name ?? opp, opponentKey: opp, opponentOrg: modelByKey(opp)?.org ?? "",
      mine: side === SIDE_A ? m.score_a : m.score_b, theirs: side === SIDE_A ? m.score_b : m.score_a, tasks: m.task_count,
      result: w === 0 ? "D" : w === side ? "W" : "L",
    };
  });
  const h = db.prepare("SELECT verified, latency_ms, checked_ts, disabled_until FROM model_health WHERE key = ?").get(key) as { verified: number; latency_ms: number | null; checked_ts: number | null; disabled_until: number } | undefined;
  const t = now();
  const status = !h || !h.checked_ts ? "unchecked" : h.disabled_until > t ? "paused" : h.verified ? "working" : "not answering";
  return {
    key, name: info.name, org: info.org, id: info.openrouter, inPrice: info.inPrice ?? null, outPrice: info.outPrice ?? null, context: info.context ?? null,
    reasoning: !!info.reasoning, status, probeLatencyMs: h?.latency_ms ?? null,
    record: modelRecord(key), week: modelRecord(key, t - 7 * DAY), duels,
  };
}

/** Holder-duel burns: total tokens burned and each burn with its transaction. */
export function burns(limit = 50) {
  const total = db.prepare("SELECT COALESCE(SUM(burn), 0) AS v, COUNT(*) AS n FROM markets WHERE burn_sig IS NOT NULL").get() as { v: number; n: number };
  const items = (db.prepare("SELECT id, model_a, model_b, burn, burn_sig, settled_ts FROM markets WHERE burn_sig IS NOT NULL ORDER BY settled_ts DESC LIMIT ?").all(limit) as { id: number; model_a: string; model_b: string; burn: number; burn_sig: string; settled_ts: number }[])
    .map((r) => ({ id: r.id, a: modelByKey(r.model_a)?.name ?? r.model_a, b: modelByKey(r.model_b)?.name ?? r.model_b, amount: r.burn, sig: r.burn_sig, ts: r.settled_ts }));
  return { total: total.v, duels: total.n, items };
}
