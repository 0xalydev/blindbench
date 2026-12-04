// Bets arrive as SOL transfers to the pool wallet with a memo "bb1 bet <duel> <A|B>".
// This file finds them (the website reports each signature right away, and a scanner reads the pool
// wallet's history every few seconds so nothing is missed), checks them and books the position.
// A transfer that cannot count as a bet (no memo, unknown duel, arrived after the lock, below the
// minimum, betting paused) is marked for a full refund to the wallet that sent it.
import type { ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import { db, getMarket, kvGet, kvSet, now } from "./db.ts";
import { env, pool } from "./env.ts";
import { connection } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { minBet, paused } from "./settings.ts";
import { parseBetMemo, parseLongBetMemo, SIDE_A, STATUS } from "../shared/protocol.ts";
import { bookLongBet } from "./long.ts";
import { poolTokenAccount, tokenInfoSync } from "./token.ts";

export interface BetTx {
  from: string;
  /** lamports for a SOL bet, token base units for a token bet */
  lamports: number;
  asset: "sol" | "token";
  /** token account the tokens came from (refunds go back there); null for SOL */
  src: string | null;
  bet: { marketId: number; side: number } | null;
  /** a weekly long-market bet ("bb1 long <id> <option>") instead of a duel bet */
  long: { marketId: number; option: number } | null;
  problem: string | null;
}

/** Read a confirmed transaction: the SOL it sent to the pool wallet (or the tokens it sent to the pool's token
 *  account) and the bet memo, if any. Pure. */
export function readBetTx(tx: ParsedTransactionWithMeta, poolAddr: string, tok: { account: string } | null = null): BetTx | null {
  if (!tx.meta || tx.meta.err) return null;
  const ixs = tx.transaction.message.instructions as any[];
  const transfers = ixs.filter((ix) => ix.program === "system" && ix.parsed?.type === "transfer" && ix.parsed.info?.destination === poolAddr);
  const tokens = tok ? ixs.filter((ix) => (ix.program === "spl-token-2022" || ix.program === "spl-token")
    && (ix.parsed?.type === "transferChecked" || ix.parsed?.type === "transfer") && ix.parsed.info?.destination === tok.account) : [];
  if (!transfers.length && !tokens.length) return null; // not money in (our own payouts, memos, ...)
  const texts = ixs.filter((ix) => ix.program === "spl-memo" && typeof ix.parsed === "string").map((ix) => ix.parsed as string);
  const memos = texts.map(parseBetMemo).filter(Boolean) as { marketId: number; side: number }[];
  const longs = texts.map(parseLongBetMemo).filter(Boolean) as { marketId: number; option: number }[];
  const n = memos.length + longs.length;
  const memoProblem = n !== 1 ? (n ? "more than one bet memo" : "no bet memo (which duel and side?)") : null;
  const bet = n === 1 && memos.length === 1 ? memos[0] : null;
  const long = n === 1 && longs.length === 1 ? longs[0] : null;
  if (tokens.length) {
    const ownerOf = (t: any) => (t.parsed.info.authority ?? t.parsed.info.multisigAuthority) as string;
    const owners = [...new Set(tokens.map(ownerOf))];
    const from = owners[0];
    const mine = tokens.filter((t) => ownerOf(t) === from);
    const amount = mine.reduce((s, t) => s + Number(t.parsed.info.tokenAmount?.amount ?? t.parsed.info.amount ?? 0), 0);
    let problem: string | null = null;
    if (transfers.length) problem = "SOL and tokens in one transaction";
    else if (owners.length > 1) problem = "several senders in one transaction";
    else if (tokens.length > 1) problem = "more than one transfer in one bet";
    else problem = memoProblem;
    return { from, lamports: amount, asset: "token", src: mine[0].parsed.info.source as string, bet, long, problem };
  }
  const sources = [...new Set(transfers.map((t) => t.parsed.info.source as string))];
  const from = sources[0];
  const lamports = transfers.filter((t) => t.parsed.info.source === from).reduce((s, t) => s + Number(t.parsed.info.lamports), 0);
  let problem: string | null = null;
  if (sources.length > 1) problem = "several senders in one transaction";
  else if (transfers.length > 1) problem = "more than one transfer in one bet";
  else problem = memoProblem;
  return { from, lamports, asset: "sol", src: null, bet, long, problem };
}

/** Wallets that top up the pool's fee reserve: the treasury (dev claim wallet) and POOL_FUNDERS. */
const funders = () => new Set([env.treasury, ...env.poolFunders].filter(Boolean));

/** Book one transfer. Returns the stored status. Safe to call twice for the same signature. */
export function applyBet(sig: string, t: BetTx, blockTs: number, slot: number): string {
  return db.transaction(() => {
    const seen = db.prepare("SELECT status FROM bets WHERE sig = ?").get(sig) as { status: string } | undefined;
    if (seen) return seen.status;
    if (t.long && !t.problem) {
      // weekly long market (SOL only)
      const lm = t.long;
      const reason = t.asset !== "sol" ? "weekly markets take SOL, not tokens" : paused() ? "betting is paused"
        : bookLongBet(sig, t.from, t.lamports, blockTs, lm.marketId, lm.option, minBet());
      if (reason) {
        const refundMin = t.asset === "token" ? env.tokenRefundMin * (tokenInfoSync() ? 10 ** tokenInfoSync()!.decimals : 1e6) : Math.round(env.refundMinSol * 1e9);
        const status = t.lamports >= refundMin ? "refund" : "kept";
        db.prepare("INSERT INTO bets (sig, user, side, amount, block_ts, slot, status, reason, ts, asset, src, long_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(sig, t.from, lm.option, t.lamports, blockTs, slot, status, reason, now(), t.asset, t.src, lm.marketId);
        log("bets", `${sig.slice(0, 10)}… weekly #${lm.marketId} from ${t.from}: ${reason} -> ${status}`);
        return status;
      }
      db.prepare("INSERT INTO bets (sig, user, side, amount, block_ts, slot, status, ts, asset, long_id) VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, 'sol', ?)").run(sig, t.from, lm.option, t.lamports, blockTs, slot, now(), lm.marketId);
      return "ok";
    }
    if (!t.bet && !t.long && t.asset === "sol" && funders().has(t.from)) {
      db.prepare("INSERT INTO bets (sig, user, amount, block_ts, slot, status, reason, ts) VALUES (?, ?, ?, ?, ?, 'deposit', 'reserve top-up', ?)").run(sig, t.from, t.lamports, blockTs, slot, now());
      return "deposit";
    }
    const m = t.bet ? getMarket(t.bet.marketId) : undefined;
    const tk = tokenInfoSync();
    const unit = t.asset === "token" && tk ? 10 ** tk.decimals : 1e9;
    let reason = t.problem;
    if (!reason && t.asset === "token" && !tk) reason = "token bets are off";
    else if (!reason && (!m || !m.onchain)) reason = "unknown duel";
    else if (!reason && (m!.currency ?? "sol") !== t.asset) reason = t.asset === "token" ? "this duel takes SOL, not tokens" : "this duel takes tokens, not SOL";
    else if (!reason && m!.status !== STATUS.OPEN) reason = "duel already finished";
    else if (!reason && blockTs >= m!.lock_ts) reason = "arrived after betting locked";
    else if (!reason && paused()) reason = "betting is paused";
    else if (!reason && t.asset === "sol" && t.lamports < minBet()) reason = "below the minimum bet";
    else if (!reason && t.asset === "token" && t.lamports < env.tokenMinBet * unit) reason = "below the minimum token bet";
    const label = `${(t.lamports / unit).toFixed(t.asset === "token" ? 0 : 4)} ${t.asset === "token" ? "tokens" : "SOL"}`;
    if (reason) {
      const refundMin = t.asset === "token" ? env.tokenRefundMin * unit : Math.round(env.refundMinSol * 1e9);
      const status = t.lamports >= refundMin ? "refund" : "kept";
      db.prepare("INSERT INTO bets (sig, market_id, user, side, amount, block_ts, slot, status, reason, ts, asset, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(sig, t.bet?.marketId ?? null, t.from, t.bet?.side ?? null, t.lamports, blockTs, slot, status, reason, now(), t.asset, t.src);
      log("bets", `${sig.slice(0, 10)}… ${label} from ${t.from}: ${reason} -> ${status}`);
      return status;
    }
    const { marketId, side } = t.bet!;
    db.prepare("INSERT INTO bets (sig, market_id, user, side, amount, block_ts, slot, status, ts, asset, src) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?)").run(sig, marketId, t.from, side, t.lamports, blockTs, slot, now(), t.asset, t.src);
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
  const tk = tokenInfoSync();
  const t = readBetTx(tx, pool().publicKey.toBase58(), tk ? { account: poolTokenAccount(tk).toBase58() } : null);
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
  const own = new Set<string>();
  for (const r of db.prepare("SELECT sig FROM transfers WHERE sig IS NOT NULL UNION SELECT create_sig FROM markets WHERE create_sig IS NOT NULL UNION SELECT settle_sig FROM markets WHERE settle_sig IS NOT NULL").all() as { sig: string }[]) own.add(r.sig);
  // SOL bets reach the pool wallet; token bets reach the pool's token account (a different address)
  const tk = tokenInfoSync();
  const targets: [PublicKey, string][] = [[pool().publicKey, "bets_cursor"]];
  if (tk) targets.push([poolTokenAccount(tk), "bets_cursor_token"]);
  for (const [addr, key] of targets) if (!(await scanAddress(addr, key, own))) return;
  kvSet("bets_synced_ts", String(started));
}

/** Returns false when a transaction is not readable yet (the cursor stays and the next scan retries). */
async function scanAddress(addr: PublicKey, cursorKey: string, own: Set<string>): Promise<boolean> {
  const cursor = kvGet(cursorKey) ?? undefined;
  const sigs: { signature: string; err: unknown }[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await connection.getSignaturesForAddress(addr, { until: cursor, before, limit: 1000 }, "confirmed");
    sigs.push(...batch);
    if (batch.length < 1000) break;
    before = batch[batch.length - 1].signature;
  }
  for (const s of sigs.reverse()) {
    if (!s.err && !own.has(s.signature)) {
      const st = await ingest(s.signature);
      if (st === "pending") return false;
    }
    kvSet(cursorKey, s.signature);
  }
  return true;
}

export function startBetScanner() {
  setInterval(() => { syncBets().catch((e) => log("bets", "scan", (e as Error).message)); }, 4_000);
  void syncBets().catch((e) => log("bets", "scan", (e as Error).message));
}
