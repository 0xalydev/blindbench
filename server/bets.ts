// Bets arrive as SOL transfers to the pool wallet with a memo "bb1 bet <duel> <A|B>".
// This file finds them (the website reports each signature right away, and a scanner reads the pool
// wallet's history every few seconds so nothing is missed), checks them and books the position.
// A transfer that cannot count as a bet (no memo, unknown duel, arrived after the lock, below the
// minimum, betting paused) is marked for a full refund to the wallet that sent it.
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { db, getMarket, kvGet, kvSet, now } from "./db.ts";
import { env, pool } from "./env.ts";
import { connection } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { minBet, paused } from "./settings.ts";
import { parseBetMemo, SIDE_A, STATUS } from "../shared/protocol.ts";

export interface BetTx { from: string; lamports: number; bet: { marketId: number; side: number } | null; problem: string | null }

/** Read a confirmed transaction: the SOL it sent to the pool wallet and the bet memo, if any. Pure. */
export function readBetTx(tx: ParsedTransactionWithMeta, poolAddr: string): BetTx | null {
  if (!tx.meta || tx.meta.err) return null;
  const ixs = tx.transaction.message.instructions as any[];
  const transfers = ixs.filter((ix) => ix.program === "system" && ix.parsed?.type === "transfer" && ix.parsed.info?.destination === poolAddr);
  if (!transfers.length) return null; // not money in (our own payouts, memos, ...)
  const sources = [...new Set(transfers.map((t) => t.parsed.info.source as string))];
  const from = sources[0];
  const lamports = transfers.filter((t) => t.parsed.info.source === from).reduce((s, t) => s + Number(t.parsed.info.lamports), 0);
  const memos = ixs.filter((ix) => ix.program === "spl-memo" && typeof ix.parsed === "string").map((ix) => parseBetMemo(ix.parsed)).filter(Boolean) as { marketId: number; side: number }[];
  let problem: string | null = null;
  if (sources.length > 1) problem = "several senders in one transaction";
  else if (transfers.length > 1) problem = "more than one transfer in one bet";
  else if (memos.length !== 1) problem = memos.length ? "more than one bet memo" : "no bet memo (which duel and side?)";
  return { from, lamports, bet: memos.length === 1 ? memos[0] : null, problem };
}

/** Wallets that top up the pool's fee reserve: the treasury (dev claim wallet) and POOL_FUNDERS. */
const funders = () => new Set([env.treasury, ...env.poolFunders].filter(Boolean));

/** Book one transfer. Returns the stored status. Safe to call twice for the same signature. */
export function applyBet(sig: string, t: BetTx, blockTs: number, slot: number): string {
  return db.transaction(() => {
    const seen = db.prepare("SELECT status FROM bets WHERE sig = ?").get(sig) as { status: string } | undefined;
    if (seen) return seen.status;
    if (!t.bet && funders().has(t.from)) {
      db.prepare("INSERT INTO bets (sig, user, amount, block_ts, slot, status, reason, ts) VALUES (?, ?, ?, ?, ?, 'deposit', 'reserve top-up', ?)").run(sig, t.from, t.lamports, blockTs, slot, now());
      return "deposit";
    }
    const m = t.bet ? getMarket(t.bet.marketId) : undefined;
    let reason = t.problem;
    if (!reason && (!m || !m.onchain)) reason = "unknown duel";
    else if (!reason && m!.status !== STATUS.OPEN) reason = "duel already finished";
    else if (!reason && blockTs >= m!.lock_ts) reason = "arrived after betting locked";
    else if (!reason && paused()) reason = "betting is paused";
    else if (!reason && t.lamports < minBet()) reason = "below the minimum bet";
    if (reason) {
      const status = t.lamports >= Math.round(env.refundMinSol * 1e9) ? "refund" : "kept";
      db.prepare("INSERT INTO bets (sig, market_id, user, side, amount, block_ts, slot, status, reason, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(sig, t.bet?.marketId ?? null, t.from, t.bet?.side ?? null, t.lamports, blockTs, slot, status, reason, now());
      log("bets", `${sig.slice(0, 10)}… ${(t.lamports / 1e9).toFixed(4)} SOL from ${t.from}: ${reason} -> ${status}`);
      return status;
    }
    const { marketId, side } = t.bet!;
    db.prepare("INSERT INTO bets (sig, market_id, user, side, amount, block_ts, slot, status, ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?)").run(sig, marketId, t.from, side, t.lamports, blockTs, slot, now());
    const a = side === SIDE_A ? t.lamports : 0, b = side === SIDE_A ? 0 : t.lamports;
    db.prepare(`INSERT INTO positions (market_id, user, amount_a, amount_b, first_ts, open) VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(market_id, user) DO UPDATE SET amount_a = amount_a + excluded.amount_a, amount_b = amount_b + excluded.amount_b, first_ts = MIN(first_ts, excluded.first_ts)`).run(marketId, t.from, a, b, blockTs);
    const tot = db.prepare(`SELECT COALESCE(SUM(amount_a),0) ta, COALESCE(SUM(amount_b),0) tb, SUM(amount_a > 0) ba, SUM(amount_b > 0) bb, COUNT(*) n FROM positions WHERE market_id = ?`).get(marketId) as { ta: number; tb: number; ba: number; bb: number; n: number };
    db.prepare("UPDATE markets SET total_a = ?, total_b = ?, bettors_a = ?, bettors_b = ?, open_positions = ?, updated_ts = ? WHERE id = ?").run(tot.ta, tot.tb, tot.ba ?? 0, tot.bb ?? 0, tot.n, now(), marketId);
    db.prepare("INSERT INTO snapshots (market_id, ts, total_a, total_b) VALUES (?, ?, ?, ?)").run(marketId, blockTs, tot.ta, tot.tb);
    db.prepare("INSERT INTO activity (market_id, user, side, amount, ts) VALUES (?, ?, ?, ?, ?)").run(marketId, t.from, side, t.lamports, blockTs);
    return "ok";
  })();
}

/** getTransaction (jsonParsed) straight over JSON-RPC, so newer transaction versions are read too
 *  (web3.js 1.x refuses anything above version 0). Falls back to version 0 on nodes that do not know v1. */
async function fetchParsed(sig: string): Promise<ParsedTransactionWithMeta | null> {
  for (const v of [1, 0]) {
    const r = await fetch(env.rpcUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: v, commitment: "confirmed" }] }),
    });
    const j = (await r.json()) as { result?: ParsedTransactionWithMeta | null; error?: { message: string } };
    if (!j.error) return j.result ?? null;
    if (v === 0 || !/maxSupportedTransactionVersion|version/i.test(j.error.message)) throw new Error(`getTransaction: ${j.error.message}`);
  }
  return null;
}

/** Look at one signature. "pending" = not visible yet (retry later). */
export async function ingest(sig: string): Promise<string> {
  const seen = db.prepare("SELECT status FROM bets WHERE sig = ?").get(sig) as { status: string } | undefined;
  if (seen) return seen.status;
  const tx = await fetchParsed(sig);
  if (!tx) return "pending";
  const t = readBetTx(tx, pool().publicKey.toBase58());
  if (!t) {
    if (!tx.meta?.err) db.prepare("INSERT OR IGNORE INTO bets (sig, status, reason, ts) VALUES (?, 'ignored', 'not a transfer to the pool', ?)").run(sig, now());
    return "ignored";
  }
  let blockTs = tx.blockTime ?? null;
  if (blockTs === null) blockTs = await connection.getBlockTime(tx.slot).catch(() => null);
  const st = applyBet(sig, t, blockTs ?? now(), tx.slot);
  announce("bets", t.bet?.marketId);
  return st;
}

let running: Promise<void> | null = null;
/** Read the pool wallet's new signatures (oldest first). Resolves once every transfer up to now is booked. */
export function syncBets(): Promise<void> {
  return (running ??= scan().finally(() => { running = null; }));
}

async function scan() {
  const started = now();
  const addr = pool().publicKey;
  const cursor = kvGet("bets_cursor") ?? undefined;
  const sigs: { signature: string; err: unknown }[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await connection.getSignaturesForAddress(addr, { until: cursor, before, limit: 1000 }, "confirmed");
    sigs.push(...batch);
    if (batch.length < 1000) break;
    before = batch[batch.length - 1].signature;
  }
  const own = new Set<string>();
  for (const r of db.prepare("SELECT sig FROM transfers WHERE sig IS NOT NULL UNION SELECT create_sig FROM markets WHERE create_sig IS NOT NULL UNION SELECT settle_sig FROM markets WHERE settle_sig IS NOT NULL").all() as { sig: string }[]) own.add(r.sig);
  for (const s of sigs.reverse()) {
    if (!s.err && !own.has(s.signature)) {
      const st = await ingest(s.signature);
      if (st === "pending") return; // keep the cursor here and try again on the next scan
    }
    kvSet("bets_cursor", s.signature);
  }
  kvSet("bets_synced_ts", String(started));
}

export function startBetScanner() {
  setInterval(() => { syncBets().catch((e) => log("bets", "scan", (e as Error).message)); }, 4_000);
  void syncBets().catch((e) => log("bets", "scan", (e as Error).message));
}
