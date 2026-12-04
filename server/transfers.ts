// Every SOL that leaves the pool wallet (winner payouts, refunds, the fee to the treasury) goes through here.
// Rows are reserved with a transfer id before anything is signed, the signature is stored before sending,
// and a reservation is released only when that signature can no longer land. So a crash or a network error
// can delay a payment but never pay it twice.
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { db, now } from "./db.ts";
import { env, pool } from "./env.ts";
import { connection } from "./chain.ts";
import { log } from "./bus.ts";

// payout / refund / fee move SOL from the pool wallet. Holder duels add: token_payout and token_refund (tokens
// from the pool's token account), burn (losing-side tokens) and prize (SOL from the dev claim wallet).
export type Purpose = "payout" | "refund" | "fee" | "token_payout" | "token_refund" | "burn" | "prize" | "long_payout" | "long_fee" | "fee_split" | "fee_burn";
export const PER_TX = 8;

// what each purpose marks as done / gives back when a transfer fails
const HANDLERS: Record<Purpose, { done: (id: number, sig: string) => void; release: (id: number) => void }> = {
  // creator-fee split (claims.ts): 50/30/20 from the claim wallet, and the burn of bought tokens
  fee_split: {
    done: (id, sig) => db.prepare("UPDATE fee_cycles SET send_sig = ? WHERE send_tx = ?").run(sig, id),
    release: (id) => {
      const c = db.prepare("SELECT id FROM fee_cycles WHERE send_tx = ?").get(id) as { id: number } | undefined;
      if (!c) return;
      db.prepare("UPDATE fee_claims SET cycle_id = NULL WHERE cycle_id = ?").run(c.id);
      db.prepare("DELETE FROM fee_cycles WHERE id = ?").run(c.id);
    },
  },
  fee_burn: {
    done: (id, sig) => db.prepare("UPDATE fee_cycles SET burn_sig = ? WHERE burn_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE fee_cycles SET burn_tx = NULL WHERE burn_tx = ?").run(id),
  },
  payout: {
    done: (id, sig) => {
      const rows = db.prepare("SELECT market_id, payout FROM positions WHERE payout_tx = ?").all(id) as { market_id: number; payout: number }[];
      db.prepare("UPDATE positions SET claimed = 1, open = 0, claim_sig = ? WHERE payout_tx = ?").run(sig, id);
      for (const r of rows) db.prepare("UPDATE markets SET paid_out = paid_out + ? WHERE id = ?").run(r.payout, r.market_id);
    },
    release: (id) => db.prepare("UPDATE positions SET payout_tx = NULL WHERE payout_tx = ?").run(id),
  },
  refund: {
    done: (id, sig) => db.prepare("UPDATE bets SET status = 'refunded', refund_sig = ? WHERE refund_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE bets SET refund_tx = NULL WHERE refund_tx = ?").run(id),
  },
  fee: {
    done: (id, sig) => db.prepare("UPDATE markets SET fee_sig = ? WHERE fee_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE markets SET fee_tx = NULL WHERE fee_tx = ?").run(id),
  },
  token_payout: {
    done: (id, sig) => HANDLERS.payout.done(id, sig),
    release: (id) => HANDLERS.payout.release(id),
  },
  token_refund: {
    done: (id, sig) => HANDLERS.refund.done(id, sig),
    release: (id) => HANDLERS.refund.release(id),
  },
  burn: {
    done: (id, sig) => db.prepare("UPDATE markets SET burn_sig = ? WHERE burn_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE markets SET burn_tx = NULL WHERE burn_tx = ?").run(id),
  },
  prize: {
    done: (id, sig) => db.prepare("UPDATE positions SET prize_sig = ? WHERE prize_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE positions SET prize_tx = NULL WHERE prize_tx = ?").run(id),
  },
  long_payout: {
    done: (id, sig) => db.prepare("UPDATE long_positions SET claimed = 1, claim_sig = ? WHERE payout_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE long_positions SET payout_tx = NULL WHERE payout_tx = ?").run(id),
  },
  long_fee: {
    done: (id, sig) => db.prepare("UPDATE long_markets SET fee_sig = ? WHERE fee_tx = ?").run(sig, id),
    release: (id) => db.prepare("UPDATE long_markets SET fee_tx = NULL WHERE fee_tx = ?").run(id),
  },
};

const finish = (id: number, purpose: Purpose, ok: boolean, sig: string | null, error = "") => db.transaction(() => {
  db.prepare("UPDATE transfers SET status = ?, error = ? WHERE id = ?").run(ok ? "done" : "failed", error.slice(0, 300), id);
  if (ok) HANDLERS[purpose].done(id, sig!); else HANDLERS[purpose].release(id);
})();

/** Resolve transfers left half-way (restart, timeout). Returns true when nothing is still in flight. */
export async function resolvePending(): Promise<boolean> {
  for (const b of db.prepare("SELECT id, purpose FROM transfers WHERE status = 'building'").all() as { id: number; purpose: Purpose }[]) finish(b.id, b.purpose, false, null, "never sent");
  const rows = db.prepare("SELECT id, purpose, sig, last_valid FROM transfers WHERE status = 'sending'").all() as { id: number; purpose: Purpose; sig: string; last_valid: number }[];
  if (!rows.length) return true;
  const sts = (await connection.getSignatureStatuses(rows.map((r) => r.sig), { searchTransactionHistory: true })).value;
  const h = await connection.getBlockHeight("confirmed");
  let clear = true;
  rows.forEach((r, i) => {
    const st = sts[i];
    if (st?.err) finish(r.id, r.purpose, false, r.sig, JSON.stringify(st.err));
    else if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) finish(r.id, r.purpose, true, r.sig);
    else if (h > r.last_valid + 10) finish(r.id, r.purpose, false, r.sig, "expired before landing");
    else clear = false;
  });
  return clear;
}

/**
 * Send one transaction paying `items` from the pool wallet. `reserve(id)` must mark the rows being paid with
 * this transfer id (inside the same DB transaction) and return what to send for them.
 */
export interface SendOpts {
  /** who signs and pays the network fee (default: the pool wallet) */
  signer?: Keypair;
  /** instructions for the reserved items (default: SOL transfers from the signer) */
  build?: (items: { to: string; lamports: number }[]) => TransactionInstruction[];
  /** compute units per item (default 2,000, a SOL transfer) */
  unitsPerItem?: number;
}

export async function sendTransfers(purpose: Purpose, reserve: (id: number) => { to: string; lamports: number }[], opts: SendOpts = {}): Promise<{ id: number; sig: string; ok: boolean; lamports: number } | null> {
  const src = opts.signer ?? pool();
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  let items: { to: string; lamports: number }[] = [];
  const id = db.transaction(() => {
    const tid = Number(db.prepare("INSERT INTO transfers (ts, purpose, status, last_valid) VALUES (?, ?, 'building', ?)").run(now(), purpose, lastValidBlockHeight).lastInsertRowid);
    items = reserve(tid).filter((x) => x.lamports > 0);
    return tid;
  })();
  if (!items.length) { finish(id, purpose, false, null, "nothing to send"); return null; }
  const tx = new Transaction({ feePayer: src.publicKey, blockhash, lastValidBlockHeight });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 5_000 + (opts.unitsPerItem ?? 2_000) * items.length }));
  if (env.priorityMicroLamports > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: env.priorityMicroLamports }));
  if (opts.build) tx.add(...opts.build(items));
  else for (const it of items) tx.add(SystemProgram.transfer({ fromPubkey: src.publicKey, toPubkey: new PublicKey(it.to), lamports: it.lamports }));
  tx.sign(src);
  const sig = bs58.encode(tx.signature!);
  const total = items.reduce((s, x) => s + x.lamports, 0);
  db.prepare("UPDATE transfers SET sig = ?, status = 'sending', lamports = ?, recipients = ? WHERE id = ?").run(sig, total, items.length, id);
  try { await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 }); }
  catch (e) { log("transfers", `${purpose} #${id} send error (will resolve by signature): ${String((e as Error).message ?? e).slice(0, 160)}`); }
  for (let k = 0; k < 40; k++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (await resolvePending()) break;
  }
  const st = (db.prepare("SELECT status FROM transfers WHERE id = ?").get(id) as { status: string }).status;
  return { id, sig, ok: st === "done", lamports: total };
}

/** What the pool wallet owes right now: open stakes, unpaid payouts, unpaid fees and pending refunds. */
export function liabilities(): number {
  const q = (sql: string) => (db.prepare(sql).get() as { v: number | null }).v ?? 0;
  // SOL only: token duels hold tokens, not SOL
  return q("SELECT SUM(p.amount_a + p.amount_b) AS v FROM positions p JOIN markets m ON m.id = p.market_id WHERE m.status = 0 AND m.currency != 'token'")
    + q("SELECT SUM(p.payout) AS v FROM positions p JOIN markets m ON m.id = p.market_id WHERE m.status != 0 AND p.claimed = 0 AND m.currency != 'token'")
    + q("SELECT SUM(fee) AS v FROM markets WHERE status = 1 AND fee > 0 AND fee_sig IS NULL")
    + q("SELECT SUM(amount) AS v FROM bets WHERE status = 'refund' AND asset != 'token'")
    // weekly long markets
    + q("SELECT SUM(p.amount) AS v FROM long_positions p JOIN long_markets m ON m.id = p.market_id WHERE m.status = 0")
    + q("SELECT SUM(p.payout) AS v FROM long_positions p JOIN long_markets m ON m.id = p.market_id WHERE m.status != 0 AND p.claimed = 0")
    + q("SELECT SUM(fee) AS v FROM long_markets WHERE status = 1 AND fee > 0 AND fee_sig IS NULL");
}

export async function poolHealth() {
  const p = pool().publicKey;
  const balance = await connection.getBalance(p);
  const owed = liabilities();
  return { pool: p.toBase58(), balance, owed, spare: balance - owed, reserveTarget: Math.round(env.poolReserveSol * 1e9) };
}
