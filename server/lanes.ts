// Rolling markets, Polymarket 5m / 15m style.
// For a lane of M minutes, window k locks at k*M*60 (clock aligned: :00, :05, :10 ...).
// Market k takes bets until its lock, then the two models run during the next M minutes and the
// result is posted as soon as grading is done. So at any moment each lane has one market taking bets
// and one duel running live, and every result is followed by the next market.
import crypto from "node:crypto";
import { db, now, type MarketRow } from "./db.ts";
import { lanesConfig, modelByKey, type Lane } from "./env.ts";
import { sendMemo } from "./chain.ts";
import { announce, log } from "./bus.ts";
import { paused } from "./settings.ts";
import { commitment, openMemo, toHex } from "../shared/protocol.ts";
import { autoPair, eligibleModels, pauseBriefly, providerUp } from "./models.ts";
import { prizeForNewDuel, tokenInfoSync } from "./token.ts";

let creating = false;
const quietUntil = new Map<string, number>(); // repeat the same warning at most every 5 minutes

/** Open one duel: the seal (hash of seed + salt) is written to Solana as a memo signed by the pool wallet
 *  before betting opens. Seed + salt stay secret on this server until the duel locks. */
export async function createDuel(a: string, b: string, lockTs: number, durationMin: number, tasks: number, lane: string | null, currency: "sol" | "token" = "sol"): Promise<number> {
  if (!modelByKey(a) || !modelByKey(b)) throw new Error(`unknown model key: ${!modelByKey(a) ? a : b} (add it to config/models.json)`);
  if (a === b) throw new Error("a duel needs two different models");
  if (paused()) throw new Error("betting is paused");
  const seed = crypto.randomBytes(32), salt = crypto.randomBytes(32);
  const commit = toHex(commitment(seed, salt));
  if (currency === "token" && !tokenInfoSync()) throw new Error("holder duel: TOKEN_CA is not set or not loaded");
  // a holder duel's SOL prize is fixed when it opens, and only if the dev claim wallet can cover it
  const prize = currency === "token" ? await prizeForNewDuel() : 0;
  const id = db.transaction(() => {
    const next = (db.prepare("SELECT COALESCE(MAX(id), -1) + 1 AS n FROM markets").get() as { n: number }).n;
    db.prepare(`INSERT INTO markets (id, model_a, model_b, commitment, open_ts, lock_ts, main, seed, salt, run_state, onchain, updated_ts, task_count, duration, lane, currency, prize)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`).run(next, a, b, commit, now(), lockTs, toHex(seed), toHex(salt), now(), tasks, durationMin, lane, currency, prize);
    return next;
  })();
  try {
    const sig = await sendMemo(openMemo({ id, lockTs, minutes: durationMin, tasks, modelA: a, modelB: b, commitment: commit }), "seal");
    // listed (onchain = 1) only once the seal is on Solana
    db.prepare("UPDATE markets SET create_sig = ?, onchain = 1, open_ts = ? WHERE id = ?").run(sig, now(), id);
    log("lanes", `#${id} [${lane ?? durationMin + "m"}] ${a} vs ${b} open${currency === "token" ? ` (holder duel, prize ${(prize / 1e9).toFixed(3)} SOL)` : ""}, locks ${new Date(lockTs * 1000).toISOString()}`);
  } catch (e) {
    db.prepare("DELETE FROM markets WHERE id = ? AND onchain = 0").run(id);
    throw e;
  }
  announce("created", id);
  return id;
}

/** Pair for a window, re-checked for free right before the duel opens: a model whose provider is down
 *  now is paused for 30 minutes and the pair is drawn again (up to 3 times). */
async function livePair(lane: Lane, lockTs: number): Promise<[string, string] | null> {
  for (let i = 0; i < 3; i++) {
    const pair = pairFor(lane, lockTs);
    if (!pair || lane.pairs !== "auto") return pair;
    const down: string[] = [];
    for (const k of pair) {
      const m = modelByKey(k);
      if (m && (await providerUp(m.openrouter)).up === false) down.push(k);
    }
    if (!down.length) return pair;
    for (const k of down) { pauseBriefly(k); log("lanes", `${k} has no provider up right now, paused 30 min and re-paired`); }
  }
  return pairFor(lane, lockTs);
}

export function pairFor(lane: Lane, lockTs: number): [string, string] | null {
  if (lane.pairs === "auto") return autoPair(lane, lockTs, eligibleModels(lane));
  const k = Math.floor(lockTs / (lane.minutes * 60));
  return lane.pairs[k % lane.pairs.length];
}

/** Next lock times a lane should have a market for (the current betting window, plus the next one when it is about to start). */
export function upcomingLocks(lane: Lane, t: number, aheadSec: number): number[] {
  const step = lane.minutes * 60;
  const next = Math.ceil((t + 1) / step) * step; // first lock in the future
  const out = [next];
  if (next - t <= aheadSec) out.push(next + step); // list the following market a little early
  return out.filter((l) => l - t > 20); // too late to open one that locks within 20s
}

export async function laneTick() {
  if (creating) return;
  creating = true;
  try {
    const cfg = lanesConfig();
    const t = now();
    for (const lane of cfg.lanes) {
      if (lane.currency === "token" && !tokenInfoSync()) continue; // holder lane needs TOKEN_CA
      for (const lock of upcomingLocks(lane, t, cfg.createAheadSec)) {
        const exists = db.prepare("SELECT id FROM markets WHERE lane = ? AND lock_ts = ?").get(lane.key, lock) as Pick<MarketRow, "id"> | undefined;
        if (exists) continue;
        const pair = await livePair(lane, lock);
        if (!pair) {
          if ((quietUntil.get(lane.key) ?? 0) < t) { quietUntil.set(lane.key, t + 300); log("lanes", `${lane.key}: fewer than 2 verified working models yet (models are tested with a paid x402 call: fund the payer wallet, then npm run models:sync)`); }
          continue;
        }
        const [a, b] = pair;
        try { await createDuel(a, b, lock, lane.minutes, lane.tasks, lane.key, lane.currency ?? "sol"); }
        catch (e) { log("lanes", `could not open ${lane.key} ${a} vs ${b}: ${(e as Error).message}`); }
      }
    }
  } finally {
    creating = false;
  }
}

export function startLanes() {
  setInterval(() => void laneTick(), 5_000);
  void laneTick();
}
