// Sends what the pool wallet owes, every few seconds: winner payouts and refunds of finished duels,
// refunds of transfers that could not count as bets, and the fee of each settled duel to the treasury.
// Never sends more than the wallet holds beyond a small floor for network fees and its own rent.
import { PublicKey } from "@solana/web3.js";
import { db } from "./db.ts";
import { env, pool } from "./env.ts";
import { connection } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { PER_TX, resolvePending, sendTransfers } from "./transfers.ts";

const FLOOR = 2_000_000; // 0.002 SOL kept for rent + fees
let busy = false;
let warned = 0;

async function spendable(): Promise<number> {
  return (await connection.getBalance(pool().publicKey)) - FLOOR;
}
/** Solana refuses to create an account with less than its rent minimum: a payment that small to an address
 *  that does not exist (yet) is held back until it can be sent. */
async function sendable<T extends { to: string; lamports: number }>(items: T[]): Promise<T[]> {
  if (!items.length) return items;
  const rentMin = await connection.getMinimumBalanceForRentExemption(0);
  const small = [...new Set(items.filter((i) => i.lamports < rentMin).map((i) => i.to))];
  if (!small.length) return items;
  const infos = await connection.getMultipleAccountsInfo(small.map((a) => new PublicKey(a)));
  const missing = new Set(small.filter((_, k) => !infos[k]));
  return items.filter((i) => i.lamports >= rentMin || !missing.has(i.to));
}

function short(what: string, need: number, have: number) {
  if (Date.now() - warned > 300_000) { warned = Date.now(); log("payout", `POOL WALLET SHORT: ${what} needs ${(need / 1e9).toFixed(4)} SOL, spendable ${(have / 1e9).toFixed(4)} SOL. Top up ${pool().publicKey.toBase58()}`); }
}

export async function payoutTick() {
  if (busy) return;
  busy = true;
  let sent = false;
  try {
    if (!(await resolvePending())) return; // something is still confirming
    // losing positions are done once the duel is settled
    if (db.prepare("UPDATE positions SET claimed = 1, open = 0 WHERE claimed = 0 AND payout = 0 AND market_id IN (SELECT id FROM markets WHERE status != 0)").run().changes) sent = true;

    // 1) winners and refunds of finished duels
    const due = (await sendable((db.prepare(`SELECT p.market_id, p.user, p.payout FROM positions p JOIN markets m ON m.id = p.market_id
      WHERE m.status != 0 AND p.claimed = 0 AND p.payout > 0 AND p.payout_tx IS NULL ORDER BY p.market_id LIMIT ?`).all(PER_TX * 4) as { market_id: number; user: string; payout: number }[])
      .map((x) => ({ ...x, to: x.user, lamports: x.payout }))));
    for (let i = 0; i < due.length; i += PER_TX) {
      const batch = due.slice(i, i + PER_TX);
      const need = batch.reduce((s, b) => s + b.payout, 0), have = await spendable();
      if (need > have) { short("payouts", need, have); break; }
      const r = await sendTransfers("payout", (id) => {
        const mark = db.prepare("UPDATE positions SET payout_tx = ? WHERE market_id = ? AND user = ? AND payout_tx IS NULL AND claimed = 0");
        for (const b of batch) mark.run(id, b.market_id, b.user);
        return (db.prepare("SELECT user AS t, payout AS l FROM positions WHERE payout_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
      });
      if (r) { sent = true; log("payout", `${r.ok ? "paid" : "pending"} ${batch.length} position(s) ${(r.lamports / 1e9).toFixed(4)} SOL ${r.sig}`); }
    }

    // 2) transfers that could not count as bets go back to their sender
    const refunds = await sendable((db.prepare("SELECT sig, user, amount FROM bets WHERE status = 'refund' AND refund_tx IS NULL ORDER BY ts LIMIT ?").all(PER_TX * 2) as { sig: string; user: string; amount: number }[])
      .map((x) => ({ ...x, to: x.user, lamports: x.amount })));
    for (let i = 0; i < refunds.length; i += PER_TX) {
      const batch = refunds.slice(i, i + PER_TX);
      const need = batch.reduce((s, b) => s + b.amount, 0), have = await spendable();
      if (need > have) { short("refunds", need, have); break; }
      const r = await sendTransfers("refund", (id) => {
        const mark = db.prepare("UPDATE bets SET refund_tx = ? WHERE sig = ? AND status = 'refund' AND refund_tx IS NULL");
        for (const b of batch) mark.run(id, b.sig);
        return (db.prepare("SELECT user AS t, amount AS l FROM bets WHERE refund_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
      });
      if (r) { sent = true; log("payout", `${r.ok ? "refunded" : "pending"} ${batch.length} transfer(s) ${r.sig}`); }
    }

    // 3) fees of settled duels to the treasury (dev claim wallet), one transfer for all that are due
    if (env.treasury) {
      const fees = db.prepare("SELECT id, fee FROM markets WHERE status = 1 AND fee > 0 AND fee_sig IS NULL AND fee_tx IS NULL LIMIT 50").all() as { id: number; fee: number }[];
      const need = fees.reduce((s, f) => s + f.fee, 0);
      if (fees.length && need <= (await spendable()) && (await sendable([{ to: env.treasury, lamports: need }])).length) {
        const r = await sendTransfers("fee", (id) => {
          const mark = db.prepare("UPDATE markets SET fee_tx = ? WHERE id = ? AND fee_sig IS NULL AND fee_tx IS NULL");
          for (const f of fees) mark.run(id, f.id);
          const total = (db.prepare("SELECT COALESCE(SUM(fee), 0) AS v FROM markets WHERE fee_tx = ?").get(id) as { v: number }).v;
          return [{ to: env.treasury, lamports: total }];
        });
        if (r) { sent = true; log("payout", `fee ${(r.lamports / 1e9).toFixed(4)} SOL to treasury ${r.ok ? "sent" : "pending"} ${r.sig}`); }
      }
    }

    // a finished duel is closed once every position and its fee are paid
    if (db.prepare(`UPDATE markets SET closed = 1 WHERE status != 0 AND closed = 0
      AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.market_id = markets.id AND p.claimed = 0)
      AND (status = 2 OR fee = 0 OR fee_sig IS NOT NULL OR ? = '')`).run(env.treasury).changes) sent = true;
  } catch (e) {
    log("payout", (e as Error).message.slice(0, 200));
  } finally {
    busy = false;
    if (sent) announce("payouts");
  }
}

export function startPayouts() {
  setInterval(() => void payoutTick(), 5_000);
}
