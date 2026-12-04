// Sends what the pool wallet owes, every few seconds: winner payouts and refunds of finished duels,
// refunds of transfers that could not count as bets, and the fee of each settled duel to the treasury.
// Never sends more than the wallet holds beyond a small floor for network fees and its own rent.
import { PublicKey } from "@solana/web3.js";
import { db } from "./db.ts";
import { env, pool } from "./env.ts";
import { connection } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { PER_TX, resolvePending, sendTransfers } from "./transfers.ts";
import { burnIx, prizeWallet, tokenInfoSync, tokenRefundIxs, tokenSendIxs } from "./token.ts";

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
      WHERE m.status != 0 AND m.currency != 'token' AND p.claimed = 0 AND p.payout > 0 AND p.payout_tx IS NULL ORDER BY p.market_id LIMIT ?`).all(PER_TX * 4) as { market_id: number; user: string; payout: number }[])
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
    const refunds = await sendable((db.prepare("SELECT sig, user, amount FROM bets WHERE status = 'refund' AND asset != 'token' AND refund_tx IS NULL ORDER BY ts LIMIT ?").all(PER_TX * 2) as { sig: string; user: string; amount: number }[])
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

    // 4) weekly long markets: winners / refunds, then the fee to the treasury
    if (await longTick()) sent = true;

    // 5) holder duels: tokens back to winners / refunds, the losing side burned, SOL prizes from the dev claim wallet
    if (await tokenTick()) sent = true;

    // a finished duel is closed once every position, its fee, its burn and its prizes are paid
    if (db.prepare(`UPDATE markets SET closed = 1 WHERE status != 0 AND closed = 0
      AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.market_id = markets.id AND p.claimed = 0)
      AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.market_id = markets.id AND p.prize > 0 AND p.prize_sig IS NULL)
      AND (burn = 0 OR burn_sig IS NOT NULL)
      AND (status = 2 OR fee = 0 OR fee_sig IS NOT NULL OR ? = '')`).run(env.treasury).changes) sent = true;
  } catch (e) {
    log("payout", (e as Error).message.slice(0, 200));
  } finally {
    busy = false;
    if (sent) announce("payouts");
  }
}

async function longTick(): Promise<boolean> {
  let sent = false;
  // losing positions are done once the market is finished
  db.prepare("UPDATE long_positions SET claimed = 1 WHERE claimed = 0 AND payout = 0 AND market_id IN (SELECT id FROM long_markets WHERE status != 0)").run();
  const due = await sendable((db.prepare(`SELECT p.market_id, p.user, p.option, p.payout FROM long_positions p JOIN long_markets m ON m.id = p.market_id
    WHERE m.status != 0 AND p.claimed = 0 AND p.payout > 0 AND p.payout_tx IS NULL ORDER BY p.market_id LIMIT ?`).all(PER_TX * 3) as { market_id: number; user: string; option: number; payout: number }[])
    .map((x) => ({ ...x, to: x.user, lamports: x.payout })));
  for (let i = 0; i < due.length; i += PER_TX) {
    const batch = due.slice(i, i + PER_TX);
    const need = batch.reduce((s, b) => s + b.payout, 0), have = await spendable();
    if (need > have) { short("weekly payouts", need, have); break; }
    const r = await sendTransfers("long_payout", (id) => {
      const mark = db.prepare("UPDATE long_positions SET payout_tx = ? WHERE market_id = ? AND user = ? AND option = ? AND payout_tx IS NULL AND claimed = 0");
      for (const b of batch) mark.run(id, b.market_id, b.user, b.option);
      return (db.prepare("SELECT user AS t, payout AS l FROM long_positions WHERE payout_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
    });
    if (r) { sent = true; log("payout", `${r.ok ? "paid" : "pending"} ${batch.length} weekly position(s) ${(r.lamports / 1e9).toFixed(4)} SOL ${r.sig}`); }
  }
  if (env.treasury) {
    const fees = db.prepare("SELECT id, fee FROM long_markets WHERE status = 1 AND fee > 0 AND fee_sig IS NULL AND fee_tx IS NULL").all() as { id: number; fee: number }[];
    const need = fees.reduce((s, f) => s + f.fee, 0);
    if (fees.length && need <= (await spendable())) {
      const r = await sendTransfers("long_fee", (id) => {
        const mark = db.prepare("UPDATE long_markets SET fee_tx = ? WHERE id = ? AND fee_sig IS NULL AND fee_tx IS NULL");
        for (const f of fees) mark.run(id, f.id);
        const total = (db.prepare("SELECT COALESCE(SUM(fee), 0) AS v FROM long_markets WHERE fee_tx = ?").get(id) as { v: number }).v;
        return [{ to: env.treasury, lamports: total }];
      });
      if (r) { sent = true; log("payout", `weekly fee ${(r.lamports / 1e9).toFixed(4)} SOL to treasury ${r.ok ? "sent" : "pending"} ${r.sig}`); }
    }
  }
  db.prepare(`UPDATE long_markets SET closed = 1 WHERE status != 0 AND closed = 0
    AND NOT EXISTS (SELECT 1 FROM long_positions p WHERE p.market_id = long_markets.id AND p.claimed = 0)
    AND (status = 2 OR fee = 0 OR fee_sig IS NOT NULL)`).run();
  return sent;
}

const TOKEN_PER_TX = 4; // each recipient may need its token account created, so fewer per transaction
const SOL_PER_TOKEN_TX = 3_000_000; // pool SOL kept for fees + a possible token account (~0.002 SOL rent)

async function tokenTick(): Promise<boolean> {
  const t = tokenInfoSync();
  if (!t) return false;
  let sent = false;
  // a) tokens back: winners' stakes and refunds of voided holder duels
  const due = db.prepare(`SELECT p.market_id, p.user, p.payout FROM positions p JOIN markets m ON m.id = p.market_id
    WHERE m.status != 0 AND m.currency = 'token' AND p.claimed = 0 AND p.payout > 0 AND p.payout_tx IS NULL ORDER BY p.market_id LIMIT ?`).all(TOKEN_PER_TX * 3) as { market_id: number; user: string; payout: number }[];
  for (let i = 0; i < due.length; i += TOKEN_PER_TX) {
    const batch = due.slice(i, i + TOKEN_PER_TX);
    const have = await spendable();
    if (have < SOL_PER_TOKEN_TX * batch.length) { short("token payouts (network fees)", SOL_PER_TOKEN_TX * batch.length, have); break; }
    const r = await sendTransfers("token_payout", (id) => {
      const mark = db.prepare("UPDATE positions SET payout_tx = ? WHERE market_id = ? AND user = ? AND payout_tx IS NULL AND claimed = 0");
      for (const b of batch) mark.run(id, b.market_id, b.user);
      return (db.prepare("SELECT user AS t, payout AS l FROM positions WHERE payout_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
    }, { build: (items) => tokenSendIxs(items.map((x) => ({ to: x.to, amount: x.lamports })), t), unitsPerItem: 80_000 });
    if (r) { sent = true; log("payout", `${r.ok ? "returned" : "pending"} tokens to ${batch.length} holder(s) ${r.sig}`); }
  }
  // b) token transfers that could not count as bets go back to the token account they came from
  const refunds = db.prepare("SELECT sig, src, amount FROM bets WHERE status = 'refund' AND asset = 'token' AND refund_tx IS NULL AND src IS NOT NULL ORDER BY ts LIMIT ?").all(TOKEN_PER_TX * 2) as { sig: string; src: string; amount: number }[];
  for (let i = 0; i < refunds.length; i += TOKEN_PER_TX) {
    const batch = refunds.slice(i, i + TOKEN_PER_TX);
    if ((await spendable()) < 1_000_000) break;
    const r = await sendTransfers("token_refund", (id) => {
      const mark = db.prepare("UPDATE bets SET refund_tx = ? WHERE sig = ? AND status = 'refund' AND refund_tx IS NULL");
      for (const b of batch) mark.run(id, b.sig);
      return (db.prepare("SELECT src AS t, amount AS l FROM bets WHERE refund_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
    }, { build: (items) => tokenRefundIxs(items.map((x) => ({ to: x.to, amount: x.lamports })), t), unitsPerItem: 15_000 });
    if (r) { sent = true; log("payout", `${r.ok ? "refunded" : "pending"} ${batch.length} token transfer(s) ${r.sig}`); }
  }
  // c) burn the losing side of settled holder duels (one burn for all that are due)
  const burns = db.prepare("SELECT id FROM markets WHERE currency = 'token' AND status = 1 AND burn > 0 AND burn_sig IS NULL AND burn_tx IS NULL LIMIT 50").all() as { id: number }[];
  if (burns.length && (await spendable()) >= 1_000_000) {
    const r = await sendTransfers("burn", (id) => {
      const mark = db.prepare("UPDATE markets SET burn_tx = ? WHERE id = ? AND burn_sig IS NULL AND burn_tx IS NULL");
      for (const b of burns) mark.run(id, b.id);
      const total = (db.prepare("SELECT COALESCE(SUM(burn), 0) AS v FROM markets WHERE burn_tx = ?").get(id) as { v: number }).v;
      return [{ to: "burn", lamports: total }];
    }, { build: (items) => [burnIx(items[0].lamports, t)], unitsPerItem: 20_000 });
    if (r) { sent = true; log("payout", `${r.ok ? "burned" : "pending burn of"} ${(r.lamports / 10 ** t.decimals).toFixed(0)} tokens from ${burns.length} duel(s) ${r.sig}`); }
  }
  // d) SOL prizes to the winners, from the dev claim wallet
  const prizes = await sendable((db.prepare(`SELECT p.market_id, p.user, p.prize FROM positions p JOIN markets m ON m.id = p.market_id
    WHERE m.currency = 'token' AND m.status = 1 AND p.prize > 0 AND p.prize_sig IS NULL AND p.prize_tx IS NULL ORDER BY p.market_id LIMIT ?`).all(PER_TX * 2) as { market_id: number; user: string; prize: number }[])
    .map((x) => ({ ...x, to: x.user, lamports: x.prize })));
  if (prizes.length) {
    let signer;
    try { signer = prizeWallet(); } catch { return sent; }
    for (let i = 0; i < prizes.length; i += PER_TX) {
      const batch = prizes.slice(i, i + PER_TX);
      const need = batch.reduce((s, b) => s + b.prize, 0) + 10_000;
      const bal = await connection.getBalance(signer.publicKey);
      if (bal - need < FLOOR) { short("holder prizes (dev claim wallet)", need, bal - FLOOR); break; }
      const r = await sendTransfers("prize", (id) => {
        const mark = db.prepare("UPDATE positions SET prize_tx = ? WHERE market_id = ? AND user = ? AND prize_tx IS NULL AND prize_sig IS NULL");
        for (const b of batch) mark.run(id, b.market_id, b.user);
        return (db.prepare("SELECT user AS t, prize AS l FROM positions WHERE prize_tx = ?").all(id) as { t: string; l: number }[]).map((x) => ({ to: x.t, lamports: x.l }));
      }, { signer });
      if (r) { sent = true; log("payout", `${r.ok ? "paid" : "pending"} holder prizes ${(r.lamports / 1e9).toFixed(4)} SOL to ${batch.length} winner(s) ${r.sig}`); }
    }
  }
  return sent;
}

export function startPayouts() {
  setInterval(() => void payoutTick(), 5_000);
}
