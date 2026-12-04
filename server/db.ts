import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.ts";

fs.mkdirSync(path.dirname(env.dbPath), { recursive: true });
export const db = new Database(env.dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS markets (
  id INTEGER PRIMARY KEY,
  pubkey TEXT, model_a TEXT, model_b TEXT, commitment TEXT,
  open_ts INTEGER, lock_ts INTEGER,
  total_a INTEGER DEFAULT 0, total_b INTEGER DEFAULT 0, bettors_a INTEGER DEFAULT 0, bettors_b INTEGER DEFAULT 0,
  status INTEGER DEFAULT 0, winner INTEGER DEFAULT 0, score_a INTEGER DEFAULT 0, score_b INTEGER DEFAULT 0,
  task_count INTEGER DEFAULT 40, fee INTEGER DEFAULT 0, settled_ts INTEGER DEFAULT 0, paid_out INTEGER DEFAULT 0,
  main INTEGER DEFAULT 0,
  seed TEXT, salt TEXT,                 -- secret until lock
  run_state TEXT DEFAULT 'pending',     -- pending | running | graded | settled | voided | error
  run_error TEXT, create_sig TEXT, settle_sig TEXT, onchain INTEGER DEFAULT 0, updated_ts INTEGER,
  duration INTEGER DEFAULT 15, lane TEXT, time_a INTEGER DEFAULT 0, time_b INTEGER DEFAULT 0, open_positions INTEGER DEFAULT 0, closed INTEGER DEFAULT 0, close_sig TEXT
);
CREATE INDEX IF NOT EXISTS markets_lane ON markets(lane, lock_ts);
CREATE TABLE IF NOT EXISTS positions (
  market_id INTEGER, user TEXT, amount_a INTEGER, amount_b INTEGER, first_ts INTEGER,
  open INTEGER DEFAULT 1, payout INTEGER, claimed INTEGER DEFAULT 0, claim_sig TEXT,
  PRIMARY KEY (market_id, user)
);
CREATE INDEX IF NOT EXISTS positions_user ON positions(user);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT, market_id INTEGER, user TEXT, side INTEGER, amount INTEGER, ts INTEGER
);
CREATE INDEX IF NOT EXISTS activity_market ON activity(market_id, ts);
CREATE TABLE IF NOT EXISTS snapshots (market_id INTEGER, ts INTEGER, total_a INTEGER, total_b INTEGER);
CREATE INDEX IF NOT EXISTS snapshots_market ON snapshots(market_id, ts);
CREATE TABLE IF NOT EXISTS results (
  market_id INTEGER, task_id TEXT, side INTEGER, kind TEXT, template TEXT,
  output TEXT, extracted TEXT, passed INTEGER, detail TEXT, latency_ms INTEGER, tokens INTEGER, api_error TEXT, timed_out INTEGER DEFAULT 0, graded_ts INTEGER,
  PRIMARY KEY (market_id, task_id, side)
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS model_health (
  key TEXT PRIMARY KEY, verified INTEGER DEFAULT 0, latency_ms INTEGER, checked_ts INTEGER, last_error TEXT,
  disabled_until INTEGER DEFAULT 0, fails INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS spend (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, model TEXT, market_id INTEGER, usd REAL, kind TEXT);
CREATE TABLE IF NOT EXISTS topups (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, usd REAL, sol REAL, swap_sig TEXT, transfer_sig TEXT, note TEXT);
-- referral program (paid only out of fees that were actually collected)
CREATE TABLE IF NOT EXISTS referrals (user TEXT PRIMARY KEY, referrer TEXT NOT NULL, ts INTEGER, sig TEXT);
CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer);
CREATE TABLE IF NOT EXISTS rewarded_markets (market_id INTEGER PRIMARY KEY, ts INTEGER);
CREATE TABLE IF NOT EXISTS rewards (
  market_id INTEGER, user TEXT, kind TEXT, source TEXT, lamports INTEGER, ts INTEGER, payout_id INTEGER,
  PRIMARY KEY (market_id, user, kind, source)
);
CREATE INDEX IF NOT EXISTS rewards_user ON rewards(user, payout_id);
CREATE TABLE IF NOT EXISTS reward_payouts (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, lamports INTEGER, users INTEGER, sig TEXT, status TEXT, last_valid INTEGER, error TEXT);
-- every transfer to the pool wallet we have looked at: accepted bets, refunds, and ignored transfers
CREATE TABLE IF NOT EXISTS bets (
  sig TEXT PRIMARY KEY, market_id INTEGER, user TEXT, side INTEGER, amount INTEGER, block_ts INTEGER, slot INTEGER,
  status TEXT,            -- ok | refund | refunded | kept | ignored
  reason TEXT, refund_tx INTEGER, refund_sig TEXT, ts INTEGER
);
CREATE INDEX IF NOT EXISTS bets_market ON bets(market_id);
-- outgoing SOL from the pool wallet (payouts, refunds, fees), reserved before sending so nothing is paid twice
CREATE TABLE IF NOT EXISTS transfers (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, purpose TEXT, lamports INTEGER, recipients INTEGER, sig TEXT, status TEXT, last_valid INTEGER, error TEXT);
-- holders-only comments on each duel
CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY AUTOINCREMENT, market_id INTEGER, user TEXT, body TEXT, ts INTEGER, sig TEXT UNIQUE, hidden INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS comments_market ON comments(market_id, ts);
`);

// columns added after the first release
function ensureColumn(table: string, col: string, decl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
}
ensureColumn("positions", "payout_tx", "INTEGER");
ensureColumn("markets", "fee_tx", "INTEGER");
ensureColumn("markets", "fee_sig", "TEXT");
// holder duels (bets in the project token)
ensureColumn("markets", "currency", "TEXT DEFAULT 'sol'");
ensureColumn("markets", "prize", "INTEGER DEFAULT 0");      // SOL prize (lamports) shared by the winners
ensureColumn("markets", "burn", "INTEGER DEFAULT 0");       // tokens (base units) of the losing side to burn
ensureColumn("markets", "burn_tx", "INTEGER");
ensureColumn("markets", "burn_sig", "TEXT");
ensureColumn("positions", "prize", "INTEGER DEFAULT 0");
ensureColumn("positions", "prize_tx", "INTEGER");
ensureColumn("positions", "prize_sig", "TEXT");
ensureColumn("bets", "asset", "TEXT DEFAULT 'sol'");        // sol | token
ensureColumn("bets", "src", "TEXT");                        // token account the tokens came from (refunds go back there)

export interface MarketRow {
  id: number; pubkey: string; model_a: string; model_b: string; commitment: string; open_ts: number; lock_ts: number;
  total_a: number; total_b: number; bettors_a: number; bettors_b: number; status: number; winner: number;
  score_a: number; score_b: number; task_count: number; fee: number; settled_ts: number; paid_out: number; main: number;
  seed: string | null; salt: string | null; run_state: string; run_error: string | null; create_sig: string | null; settle_sig: string | null; onchain: number; updated_ts: number;
  duration: number; lane: string | null; time_a: number; time_b: number; open_positions: number; closed: number; close_sig: string | null;
  fee_tx: number | null; fee_sig: string | null;
  currency: "sol" | "token"; prize: number; burn: number; burn_tx: number | null; burn_sig: string | null;
}
export interface PositionRow { market_id: number; user: string; amount_a: number; amount_b: number; first_ts: number; open: number; payout: number | null; claimed: number; claim_sig: string | null; payout_tx: number | null }
export interface ResultRow { market_id: number; task_id: string; side: number; kind: string; template: string; output: string; extracted: string; passed: number; detail: string; latency_ms: number; tokens: number; api_error: string | null; timed_out: number; graded_ts: number }

export const now = () => Math.floor(Date.now() / 1000);
export const getMarket = (id: number) => db.prepare("SELECT * FROM markets WHERE id = ?").get(id) as MarketRow | undefined;
export const kvGet = (k: string) => (db.prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined)?.v;
export const kvSet = (k: string, v: string) => db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
