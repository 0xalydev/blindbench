// Weekly long markets, Polymarket style: "Which model wins the most duels this week?"
// - one market per UTC week (Monday 00:00 -> next Monday 00:00), with 6 models as options
// - betting is open for the first 3 days, then locks; the week's graded duels decide it
// - winner = the option with the most duel wins in the week (tie: fewer losses; still tied or no wins: refund)
// - parimutuel in SOL: winners share the whole pool minus the platform fee, by stake
// The options and lock/end times are written to Solana (memo) before betting; the result + win counts after.
import { db, now } from "./db.ts";
import { modelByKey } from "./env.ts";
import { sendMemo } from "./chain.ts";
import { syncBets } from "./bets.ts";
import { feeBps } from "./settings.ts";
import { announce, log } from "./bus.ts";
import { eligibleModels } from "./models.ts";
import { lanesConfig } from "./env.ts";
import { feeFor, longOpenMemo, longResultMemo, longWinner, multiplier, STATUS } from "../shared/protocol.ts";

const WEEK = 7 * 86400;
const MONDAY0 = 4 * 86400; // 1970-01-05 00:00 UTC was a Monday
export const LONG_OPTIONS = 6;
export const LONG_BET_DAYS = 3;

db.exec(`
CREATE TABLE IF NOT EXISTS long_markets (
  id INTEGER PRIMARY KEY, kind TEXT, title TEXT, options TEXT, open_ts INTEGER, lock_ts INTEGER, end_ts INTEGER,
  status INTEGER DEFAULT 0, winner INTEGER DEFAULT -1, wins TEXT, fee INTEGER DEFAULT 0, create_sig TEXT, settle_sig TEXT,
  fee_tx INTEGER, fee_sig TEXT, result_note TEXT, closed INTEGER DEFAULT 0, onchain INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS long_positions (
  market_id INTEGER, user TEXT, option INTEGER, amount INTEGER, first_ts INTEGER,
  payout INTEGER, claimed INTEGER DEFAULT 0, payout_tx INTEGER, claim_sig TEXT,
  PRIMARY KEY (market_id, user, option)
);
`);
{
  const cols = db.prepare("PRAGMA table_info(bets)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "long_id")) db.exec("ALTER TABLE bets ADD COLUMN long_id INTEGER");
}

export interface LongRow {
  id: number; kind: string; title: string; options: string; open_ts: number; lock_ts: number; end_ts: number; status: number; winner: number;
  wins: string | null; fee: number; create_sig: string | null; settle_sig: string | null; fee_tx: number | null; fee_sig: string | null; result_note: string | null; closed: number; onchain: number;
}
export const getLong = (id: number) => db.prepare("SELECT * FROM long_markets WHERE id = ?").get(id) as LongRow | undefined;
const optionsOf = (m: LongRow) => JSON.parse(m.options) as string[];
export const weekStart = (t: number) => MONDAY0 + Math.floor((t - MONDAY0) / WEEK) * WEEK;
const totalsOf = (id: number, n: number) => {
  const out = Array(n).fill(0) as number[];
  for (const r of db.prepare("SELECT option, SUM(amount) AS v FROM long_positions WHERE market_id = ? GROUP BY option").all(id) as { option: number; v: number }[]) if (r.option < n) out[r.option] = r.v;
  return out;
};

/** Wins/losses of each option in graded duels settled during [from, to). */
export function weekRecord(keys: string[], from: number, to: number) {
  const wins = keys.map(() => 0), losses = keys.map(() => 0);
  const rows = db.prepare("SELECT model_a, model_b, winner FROM markets WHERE status = ? AND settled_ts >= ? AND settled_ts < ?").all(STATUS.SETTLED, from, to) as { model_a: string; model_b: string; winner: number }[];
  for (const r of rows) {
    const [w, l] = r.winner === 1 ? [r.model_a, r.model_b] : [r.model_b, r.model_a];
    const iw = keys.indexOf(w), il = keys.indexOf(l);
    if (iw >= 0) wins[iw]++;
    if (il >= 0) losses[il]++;
  }
  return { wins, losses };
}

/** The 6 options: models that fought the most graded duels last week, filled up with working models. */
function pickOptions(t: number): string[] {
  const working = new Set(lanesConfig().lanes.flatMap((l) => eligibleModels(l).map((m) => m.key)));
  const busy = db.prepare(`SELECT k, COUNT(*) n FROM (SELECT model_a k FROM markets WHERE status = 1 AND settled_ts >= ? UNION ALL SELECT model_b k FROM markets WHERE status = 1 AND settled_ts >= ?) GROUP BY k ORDER BY n DESC`).all(t - WEEK, t - WEEK) as { k: string; n: number }[];
  const out: string[] = [];
  for (const b of busy) if (working.has(b.k) && modelByKey(b.k) && out.length < LONG_OPTIONS) out.push(b.k);
  for (const k of [...working].sort()) if (!out.includes(k) && out.length < LONG_OPTIONS) out.push(k);
  return out;
}

/** Opens this week's market if it is missing and betting has not closed yet. */
export async function ensureWeeklyMarket(): Promise<void> {
  const t = now();
  const open = weekStart(t);
  const id = Math.floor((open - MONDAY0) / WEEK);
  const lock = open + LONG_BET_DAYS * 86400, end = open + WEEK;
  if (getLong(id) || t >= lock - 3600) return;
  const keys = pickOptions(t);
  if (keys.length < 2) return;
  db.prepare("INSERT INTO long_markets (id, kind, title, options, open_ts, lock_ts, end_ts, status, onchain) VALUES (?, 'weekly_top', ?, ?, ?, ?, ?, 0, 0)")
    .run(id, `Which model wins the most duels this week?`, JSON.stringify(keys), t, lock, end);
  try {
    const sig = await sendMemo(longOpenMemo(id, lock, end, keys), "weekly open");
    db.prepare("UPDATE long_markets SET create_sig = ?, onchain = 1 WHERE id = ?").run(sig, id);
    log("long", `weekly #${id} open: ${keys.join(", ")}; bets until ${new Date(lock * 1000).toISOString()}`);
    announce("long", id);
  } catch (e) {
    db.prepare("DELETE FROM long_markets WHERE id = ? AND onchain = 0").run(id);
    log("long", `could not open weekly #${id}: ${(e as Error).message}`);
  }
}

/** What one position receives once the market is settled or refunded. Pure. */
export function longPayout(status: number, winner: number, totals: number[], fee: number, option: number, amount: number): number {
  if (status === STATUS.VOIDED) return amount;
  if (status !== STATUS.SETTLED || option !== winner) return 0;
  const side = totals[winner] ?? 0, pool = totals.reduce((s, x) => s + x, 0);
  if (!side) return 0;
  return Number((BigInt(amount) * BigInt(pool - fee)) / BigInt(side));
}

let settling = false;
/** Settles every weekly market whose week has ended. */
export async function settleLongMarkets(): Promise<void> {
  if (settling) return;
  settling = true;
  try {
    const due = db.prepare("SELECT * FROM long_markets WHERE status = 0 AND onchain = 1 AND end_ts <= ?").all(now()) as LongRow[];
    if (!due.length) return;
    await syncBets();
    for (const m of due) {
      const keys = optionsOf(m);
      const { wins, losses } = weekRecord(keys, m.open_ts, m.end_ts);
      const totals = totalsOf(m.id, keys.length);
      const pool = totals.reduce((s, x) => s + x, 0);
      let winner = longWinner(wins, losses);
      let note: string | null = null;
      if (winner === null) note = "no single model had the most wins, everyone refunded";
      else if (!totals[winner]) { note = "nobody backed the winning model, everyone refunded"; winner = null; }
      const status = winner === null ? STATUS.VOIDED : STATUS.SETTLED;
      const fee = status === STATUS.SETTLED ? Number(feeFor(BigInt(pool), feeBps())) : 0;
      const sig = await sendMemo(longResultMemo(m.id, winner, wins), "weekly result");
      db.transaction(() => {
        db.prepare("UPDATE long_markets SET status = ?, winner = ?, wins = ?, fee = ?, settle_sig = ?, result_note = ? WHERE id = ?")
          .run(status, winner ?? -1, JSON.stringify({ wins, losses }), fee, sig, note, m.id);
        const set = db.prepare("UPDATE long_positions SET payout = ? WHERE market_id = ? AND user = ? AND option = ?");
        for (const p of db.prepare("SELECT user, option, amount FROM long_positions WHERE market_id = ?").all(m.id) as { user: string; option: number; amount: number }[])
          set.run(longPayout(status, winner ?? -1, totals, fee, p.option, p.amount), m.id, p.user, p.option);
      })();
      log("long", `weekly #${m.id} ${status === STATUS.SETTLED ? `settled: ${keys[winner!]} (${wins[winner!]} wins), fee ${(fee / 1e9).toFixed(4)} SOL` : `refunded: ${note}`} ${sig}`);
      announce("long", m.id);
    }
  } catch (e) {
    log("long", `settle error (retry in a minute): ${(e as Error).message.slice(0, 200)}`);
  } finally {
    settling = false;
  }
}

/** Book a weekly bet (called from applyBet inside its DB transaction). Returns a refund reason or null. */
export function bookLongBet(sig: string, from: string, lamports: number, blockTs: number, marketId: number, option: number, minBetLamports: number): string | null {
  const m = getLong(marketId);
  if (!m || !m.onchain) return "unknown weekly market";
  if (m.status !== STATUS.OPEN) return "weekly market already finished";
  if (blockTs >= m.lock_ts) return "arrived after betting locked";
  if (option < 0 || option >= optionsOf(m).length) return "unknown option";
  if (lamports < minBetLamports) return "below the minimum bet";
  db.prepare(`INSERT INTO long_positions (market_id, user, option, amount, first_ts) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(market_id, user, option) DO UPDATE SET amount = amount + excluded.amount`).run(marketId, from, option, lamports, blockTs);
  return null;
}

/** Public view of one weekly market. */
export function publicLong(m: LongRow, user?: string) {
  const keys = optionsOf(m);
  const totals = totalsOf(m.id, keys.length);
  const pool = totals.reduce((s, x) => s + x, 0);
  const fb = feeBps();
  const rec = m.wins ? (JSON.parse(m.wins) as { wins: number[]; losses: number[] }) : weekRecord(keys, m.open_ts, Math.min(now(), m.end_ts));
  const bettors = (db.prepare("SELECT option, COUNT(*) n FROM long_positions WHERE market_id = ? GROUP BY option").all(m.id) as { option: number; n: number }[]);
  const t = now();
  const phase = m.status === STATUS.SETTLED ? "settled" : m.status === STATUS.VOIDED ? "void" : t < m.lock_ts ? "open" : "running";
  const mine = user ? db.prepare("SELECT option, amount, payout, claimed, claim_sig FROM long_positions WHERE market_id = ? AND user = ?").all(m.id, user) : [];
  return {
    id: m.id, title: m.title, phase, openTs: m.open_ts, lockTs: m.lock_ts, endTs: m.end_ts, status: m.status, winner: m.winner,
    pool, fee: m.fee, feeBps: fb, createSig: m.create_sig, settleSig: m.settle_sig, note: m.result_note,
    options: keys.map((k, i) => {
      const info = modelByKey(k);
      const others = pool - totals[i];
      return {
        key: k, name: info?.name ?? k, org: info?.org ?? "", total: totals[i], bettors: bettors.find((b) => b.option === i)?.n ?? 0,
        price: pool ? totals[i] / pool : 1 / keys.length,
        mult: totals[i] ? multiplier(BigInt(totals[i]), BigInt(others), 1, fb) : 0,
        wins: rec.wins[i] ?? 0, losses: rec.losses[i] ?? 0,
      };
    }),
    mine,
  };
}
export const listLong = (user?: string) => (db.prepare("SELECT * FROM long_markets WHERE onchain = 1 ORDER BY id DESC LIMIT 20").all() as LongRow[]).map((m) => publicLong(m, user));

export function startLong() {
  const tick = () => { void ensureWeeklyMarket(); void settleLongMarkets(); };
  setInterval(tick, 60_000);
  setTimeout(tick, 15_000);
}
