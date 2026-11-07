// Referral program, modelled on Polymarket's referral program.
// Paid ONLY out of the fee a settled duel actually collected, never from our own pocket:
//  - every position "generates" fee = market fee x (its stake / pool)   (void duels take no fee -> no rewards)
//  - the referrer gets directPct, the referrer's referrer indirectPct, during the referred wallet's
//    first windowDays, if that referrer has minReferrerVolumeSol lifetime settled volume
// Rewards accrue per duel when it settles and are sent once a day (payout.hourUtc) from the dev claim wallet
// (REWARDS_PAYER_KEYPAIR, default TOPUP_SOURCE_KEYPAIR), which is where the fees arrive.
import fs from "node:fs";
import bs58 from "bs58";
import path from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { db, now, type MarketRow } from "./db.ts";
import { env, loadKeypair, ROOT } from "./env.ts";
import { connection } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { STATUS } from "../shared/protocol.ts";
import { isPubkey, referralMessage, verifyWalletSig } from "./sig.ts";

const DAY = 86400;
const LAMPORTS = 1_000_000_000;

export interface RewardsConfig {
  enabled: boolean;
  referral: { directPct: number; indirectPct: number; windowDays: number; minReferrerVolumeSol: number };
  payout: { hourUtc: number; minSol: number; keepSol: number; perTx: number };
}

export function rewardsConfig(): RewardsConfig {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, "config/rewards.json"), "utf8")) as RewardsConfig;
  if (c.referral.directPct + c.referral.indirectPct > 100) throw new Error("config/rewards.json: referral shares exceed 100% of the fee");
  return c;
}

// ---------------- volume (settled duels only: those are the ones that paid a fee) ----------------
export function settledVolume(user: string, fromTs: number, toTs: number): number {
  const r = db.prepare(`SELECT COALESCE(SUM(p.amount_a + p.amount_b), 0) AS v FROM positions p JOIN markets m ON m.id = p.market_id
    WHERE p.user = ? AND m.status = ? AND m.settled_ts > ? AND m.settled_ts <= ?`).get(user, STATUS.SETTLED, fromTs, toTs) as { v: number };
  return r.v;
}

const referrerOf = (user: string) => (db.prepare("SELECT referrer, ts FROM referrals WHERE user = ?").get(user) as { referrer: string; ts: number } | undefined);

/** Book the rewards for one settled duel. Idempotent: a duel is processed once. */
export function accrueMarket(m: MarketRow, cfg = rewardsConfig()): number {
  if (db.prepare("SELECT 1 FROM rewarded_markets WHERE market_id = ?").get(m.id)) return 0;
  const pool = m.total_a + m.total_b;
  let booked = 0;
  const tx = db.transaction(() => {
    db.prepare("INSERT INTO rewarded_markets (market_id, ts) VALUES (?, ?)").run(m.id, now());
    if (m.status !== STATUS.SETTLED || m.fee <= 0 || pool <= 0) return;
    const ins = db.prepare("INSERT OR IGNORE INTO rewards (market_id, user, kind, source, lamports, ts) VALUES (?, ?, ?, ?, ?, ?)");
    const positions = db.prepare("SELECT user, amount_a, amount_b FROM positions WHERE market_id = ?").all(m.id) as { user: string; amount_a: number; amount_b: number }[];
    const t = m.settled_ts;
    for (const p of positions) {
      const stake = p.amount_a + p.amount_b;
      if (stake <= 0) continue;
      const feeGen = Math.floor((m.fee * stake) / pool);
      if (feeGen <= 0) continue;
      // referral shares, only inside the referred wallet's first windowDays
      const ref = referrerOf(p.user);
      if (!ref || t > ref.ts + cfg.referral.windowDays * DAY || t < ref.ts) continue;
      const minVol = cfg.referral.minReferrerVolumeSol * LAMPORTS;
      if (settledVolume(ref.referrer, 0, t) >= minVol) {
        const r1 = Math.floor((feeGen * cfg.referral.directPct) / 100);
        if (r1 > 0) { ins.run(m.id, ref.referrer, "ref1", p.user, r1, t); booked += r1; }
      }
      const up = referrerOf(ref.referrer);
      if (up && up.referrer !== p.user && settledVolume(up.referrer, 0, t) >= minVol) {
        const r2 = Math.floor((feeGen * cfg.referral.indirectPct) / 100);
        if (r2 > 0) { ins.run(m.id, up.referrer, "ref2", p.user, r2, t); booked += r2; }
      }
    }
  });
  tx();
  return booked;
}

export function accrueAll(): number {
  const cfg = rewardsConfig();
  if (!cfg.enabled) return 0;
  const rows = db.prepare(`SELECT * FROM markets WHERE status != 0 AND id NOT IN (SELECT market_id FROM rewarded_markets) ORDER BY settled_ts ASC LIMIT 200`).all() as MarketRow[];
  let total = 0;
  for (const m of rows) total += accrueMarket(m, cfg);
  if (total > 0) announce("rewards");
  return total;
}

// ---------------- referral sign-up ----------------
export function registerReferral(body: { user?: unknown; referrer?: unknown; ts?: unknown; signature?: unknown }): { ok: true } | { error: string } {
  const { user, referrer, ts, signature } = body;
  if (!isPubkey(user) || !isPubkey(referrer)) return { error: "bad wallet address" };
  if (user === referrer) return { error: "you cannot refer yourself" };
  if (typeof ts !== "number" || Math.abs(now() - ts) > 600) return { error: "signature expired, try again" };
  if (typeof signature !== "string" || !verifyWalletSig(user, referralMessage(user, referrer, ts), signature)) return { error: "signature does not match the wallet" };
  const why = canJoin(user);
  if (why) return { error: why };
  if (referrerOf(referrer)?.referrer === user) return { error: "that wallet was invited by you" };
  db.prepare("INSERT INTO referrals (user, referrer, ts, sig) VALUES (?, ?, ?, ?)").run(user, referrer, now(), signature);
  announce("rewards");
  return { ok: true };
}

/** null if the wallet may still link a referrer, else the reason. Only new wallets can be referred. */
export function canJoin(user: string): string | null {
  if (referrerOf(user)) return "this wallet already has a referrer";
  const first = db.prepare("SELECT MIN(first_ts) AS t FROM positions WHERE user = ?").get(user) as { t: number | null };
  if (first.t !== null && first.t < now() - 3600) return "only new wallets can join with a referral link";
  return null;
}

// ---------------- what the website shows ----------------
export function rewardsView(user: string) {
  const cfg = rewardsConfig();
  const t = now();
  const lifetime = settledVolume(user, 0, t);
  const sum = (where: string, ...a: unknown[]) => (db.prepare(`SELECT COALESCE(SUM(lamports), 0) AS v FROM rewards WHERE user = ? AND ${where}`).get(user, ...a) as { v: number }).v;
  const ref = referrerOf(user);
  const direct = db.prepare("SELECT user, ts FROM referrals WHERE referrer = ? ORDER BY ts DESC").all(user) as { user: string; ts: number }[];
  const indirect = (db.prepare("SELECT COUNT(*) AS n FROM referrals r JOIN referrals d ON d.user = r.referrer WHERE d.referrer = ?").get(user) as { n: number }).n;
  const paidFromUser = db.prepare("SELECT source, COALESCE(SUM(lamports), 0) AS v FROM rewards WHERE user = ? AND kind = 'ref1' GROUP BY source").all(user) as { source: string; v: number }[];
  return {
    config: cfg,
    referrer: ref ? { wallet: ref.referrer, since: ref.ts, until: ref.ts + cfg.referral.windowDays * DAY } : null,
    canJoin: canJoin(user) === null,
    lifetimeVolume: lifetime,
    referrerEligible: lifetime >= cfg.referral.minReferrerVolumeSol * LAMPORTS,
    earned: { ref1: sum("kind = 'ref1'"), ref2: sum("kind = 'ref2'") },
    pending: sum("payout_id IS NULL"),
    paid: (db.prepare(`SELECT COALESCE(SUM(r.lamports), 0) AS v FROM rewards r JOIN reward_payouts p ON p.id = r.payout_id WHERE r.user = ? AND p.status = 'paid'`).get(user) as { v: number }).v,
    referrals: direct.map((d) => ({ wallet: d.user, since: d.ts, active: t <= d.ts + cfg.referral.windowDays * DAY, earned: paidFromUser.find((x) => x.source === d.user)?.v ?? 0 })),
    indirectCount: indirect,
    payouts: db.prepare(`SELECT p.id, p.ts, p.sig, p.status, SUM(r.lamports) AS lamports FROM reward_payouts p JOIN rewards r ON r.payout_id = p.id WHERE r.user = ? GROUP BY p.id ORDER BY p.ts DESC LIMIT 30`).all(user),
    recent: db.prepare("SELECT market_id AS marketId, kind, source, lamports, ts, payout_id IS NOT NULL AS sent FROM rewards WHERE user = ? ORDER BY ts DESC LIMIT 30").all(user),
    nextPayoutTs: nextPayoutTs(cfg, t),
  };
}

export function nextPayoutTs(cfg: RewardsConfig, t = now()) {
  const today = Math.floor(t / DAY) * DAY + cfg.payout.hourUtc * 3600;
  return t < today ? today : today + DAY;
}

// ---------------- daily payout ----------------
let payer: Keypair | null = null;
export const rewardsPayer = () => (payer ??= loadKeypair(process.env.REWARDS_PAYER_KEYPAIR?.trim() || env.topupSourceKeypair, "REWARDS_PAYER_KEYPAIR / TOPUP_SOURCE_KEYPAIR"));

const release = (id: number, status: string, error: string) => db.transaction(() => {
  db.prepare("UPDATE reward_payouts SET status = ?, error = ? WHERE id = ?").run(status, error, id);
  db.prepare("UPDATE rewards SET payout_id = NULL WHERE payout_id = ?").run(id);
})();

/** Resolve payouts left in "sending" (e.g. after a restart) before sending anything new. */
async function settlePending(): Promise<boolean> {
  // "building" = reserved but never signed or sent (process stopped in between): safe to release
  for (const b of db.prepare("SELECT id FROM reward_payouts WHERE status = 'building'").all() as { id: number }[]) release(b.id, "failed", "not sent");
  const rows = db.prepare("SELECT id, sig, last_valid FROM reward_payouts WHERE status = 'sending'").all() as { id: number; sig: string; last_valid: number }[];
  if (!rows.length) return true;
  const sts = (await connection.getSignatureStatuses(rows.map((r) => r.sig), { searchTransactionHistory: true })).value;
  const h = await connection.getBlockHeight("confirmed");
  let clear = true;
  rows.forEach((r, i) => {
    const st = sts[i];
    if (st?.err) release(r.id, "failed", JSON.stringify(st.err));
    else if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) db.prepare("UPDATE reward_payouts SET status = 'paid' WHERE id = ?").run(r.id);
    else if (h > r.last_valid + 10) release(r.id, "failed", "expired before landing");
    else clear = false;
  });
  return clear;
}

export async function payoutRun(): Promise<{ sent: number; lamports: number; skipped: string[] }> {
  const cfg = rewardsConfig();
  const out = { sent: 0, lamports: 0, skipped: [] as string[] };
  if (!(await settlePending())) { out.skipped.push("an earlier payout is still confirming"); return out; }
  const src = rewardsPayer();
  if (env.treasury && src.publicKey.toBase58() !== env.treasury) log("rewards", `note: payer ${src.publicKey.toBase58()} is not TREASURY_WALLET ${env.treasury}`);
  const minL = Math.round(cfg.payout.minSol * LAMPORTS);
  const owed = db.prepare("SELECT user, SUM(lamports) AS v FROM rewards WHERE payout_id IS NULL GROUP BY user HAVING v >= ? ORDER BY v DESC").all(minL) as { user: string; v: number }[];
  if (!owed.length) return out;
  const rentMin = await connection.getMinimumBalanceForRentExemption(0);
  const infos = await connection.getMultipleAccountsInfo(owed.map((o) => new PublicKey(o.user)).slice(0, 100));
  let budget = (await connection.getBalance(src.publicKey)) - Math.round(cfg.payout.keepSol * LAMPORTS);
  const ready = owed.slice(0, 100).filter((o, i) => {
    if (!infos[i] && o.v < rentMin) { out.skipped.push(`${o.user}: below rent minimum for a new account, kept for later`); return false; }
    if (o.v > budget) { out.skipped.push(`${o.user}: payer balance too low`); return false; }
    budget -= o.v + 10_000;
    return true;
  });
  for (let i = 0; i < ready.length; i += cfg.payout.perTx) {
    const batch = ready.slice(i, i + cfg.payout.perTx);
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    // reserve the exact rows, then build the transfers from what was reserved
    const id = db.transaction(() => {
      const pid = Number(db.prepare("INSERT INTO reward_payouts (ts, status, last_valid) VALUES (?, 'building', ?)").run(now(), lastValidBlockHeight).lastInsertRowid);
      const mark = db.prepare("UPDATE rewards SET payout_id = ? WHERE payout_id IS NULL AND user = ?");
      for (const b of batch) mark.run(pid, b.user);
      return pid;
    })();
    const sums = db.prepare("SELECT user, SUM(lamports) AS v FROM rewards WHERE payout_id = ? GROUP BY user").all(id) as { user: string; v: number }[];
    const tx = new Transaction({ feePayer: src.publicKey, blockhash, lastValidBlockHeight });
    if (env.priorityMicroLamports > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: env.priorityMicroLamports }));
    for (const s of sums) tx.add(SystemProgram.transfer({ fromPubkey: src.publicKey, toPubkey: new PublicKey(s.user), lamports: s.v }));
    tx.sign(src);
    const sig = bs58.encode(tx.signature!);
    const total = sums.reduce((a, s) => a + s.v, 0);
    db.prepare("UPDATE reward_payouts SET sig = ?, status = 'sending', lamports = ?, users = ? WHERE id = ?").run(sig, total, sums.length, id);
    try {
      await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    } catch (e) {
      // A failed simulation never reaches the chain, but a network error might have: in both cases the
      // rows stay reserved until the signature is seen or its blockhash expires, so nothing is paid twice.
      out.skipped.push(`batch ${id}: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
    for (let k = 0; k < 60; k++) {
      await new Promise((r) => setTimeout(r, 1500));
      if (await settlePending()) break;
    }
    const st = db.prepare("SELECT status FROM reward_payouts WHERE id = ?").get(id) as { status: string };
    if (st.status === "paid") { out.sent += sums.length; out.lamports += total; log("rewards", `paid ${sums.length} wallets ${(total / LAMPORTS).toFixed(6)} SOL ${sig}`); }
  }
  if (out.sent) announce("rewards");
  return out;
}

export function startRewards() {
  const cfg = rewardsConfig();
  if (!cfg.enabled) { log("rewards", "disabled in config/rewards.json"); return; }
  setInterval(() => { try { accrueAll(); } catch (e) { log("rewards", "accrue", (e as Error).message); } }, 30_000);
  let canPay = true;
  try { log("rewards", `payouts from ${rewardsPayer().publicKey.toBase58()} daily at ${String(cfg.payout.hourUtc).padStart(2, "0")}:00 UTC`); }
  catch (e) { canPay = false; log("rewards", `payouts off: ${(e as Error).message}`); }
  if (!canPay) return;
  let busy = false;
  setInterval(async () => {
    const c = rewardsConfig();
    const day = new Date().toISOString().slice(0, 10);
    const due = new Date().getUTCHours() >= c.payout.hourUtc;
    const last = (db.prepare("SELECT v FROM kv WHERE k = 'rewards_paid_day'").get() as { v: string } | undefined)?.v;
    if (busy || !due || last === day) return;
    busy = true;
    try {
      accrueAll();
      const r = await payoutRun();
      if (!r.skipped.some((s) => s.startsWith("an earlier payout"))) db.prepare("INSERT INTO kv (k, v) VALUES ('rewards_paid_day', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(day);
      if (r.skipped.length) log("rewards", "skipped:", r.skipped.join("; "));
    } catch (e) { log("rewards", "payout", (e as Error).message); }
    finally { busy = false; }
  }, 60_000);
}
