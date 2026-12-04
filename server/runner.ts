// At lock time: regenerate the sealed tasks from the seed, send every task to both models at the
// same moment, grade each answer with code as it arrives (shown live on the site), then settle:
// the result (scores, total answer times for the tie-break, seed + salt reveal) is written to Solana
// as a memo signed by the pool wallet, and every position's payout is booked for payouts.ts to send.
// The whole run must finish inside the lane window (5 or 15 minutes).
import { db, getMarket, now, type MarketRow, type ResultRow } from "./db.ts";
import { env, laneByMinutes, lanesConfig, modelByKey } from "./env.ts";
import { sendMemo } from "./chain.ts";
import { syncBets } from "./bets.ts";
import { feeBps } from "./settings.ts";
import { ask } from "./llm.ts";
import { noteDuelHealth } from "./models.ts";
import { grade } from "./grader.ts";
import { announce, log } from "./bus.ts";
import { generateTasks, type Task } from "../shared/tasks.ts";
import { decideWinner, feeFor, fromHex, payoutFor, resultMemo, STATUS, SIDE_A, SIDE_B } from "../shared/protocol.ts";

/** Final status, winner and fee of a duel. Refund when the models broke, when the result is a full tie,
 *  or when one side has no bets (nobody to pay the winners). Pure. */
export function decide(totalA: number, totalB: number, sa: number, sb: number, ta: number, tb: number, broken: boolean, bps: number) {
  const winner = broken ? 0 : decideWinner(sa, sb, ta, tb);
  if (broken || winner === 0 || totalA === 0 || totalB === 0) return { status: STATUS.VOIDED as number, winner: 0, fee: 0 };
  return { status: STATUS.SETTLED as number, winner, fee: Number(feeFor(BigInt(totalA + totalB), bps)) };
}

/** Holder duel, one position: tokens sent back (all of them on a refund, the winning side's stake on a win)
 *  and its share of the SOL prize (by tokens staked on the winning side). Losing-side tokens are burned. Pure. */
export function tokenPayout(status: number, winner: number, totalA: number, totalB: number, prize: number, amountA: number, amountB: number) {
  if (status === STATUS.VOIDED) return { tokens: amountA + amountB, prize: 0 };
  if (status !== STATUS.SETTLED) return { tokens: 0, prize: 0 };
  const [stake, side] = winner === SIDE_A ? [amountA, totalA] : [amountB, totalB];
  if (!stake || !side) return { tokens: 0, prize: 0 };
  return { tokens: stake, prize: Number((BigInt(prize) * BigInt(stake)) / BigInt(side)) };
}

/** Write the result memo, then book the final status and every position's payout in one DB transaction. */
export async function finalize(id: number, sa: number, sb: number, ta: number, tb: number, broken: boolean, reason: string | null) {
  await syncBets(); // every bet that landed before the lock is booked
  const m = getMarket(id)!;
  if (m.status !== STATUS.OPEN) return m.status;
  const token = (m.currency ?? "sol") === "token";
  // holder duels take no fee: the losing side's tokens are burned instead
  const d = decide(m.total_a, m.total_b, sa, sb, ta, tb, broken, token ? 0 : feeBps());
  const burn = token && d.status === STATUS.SETTLED ? (d.winner === SIDE_A ? m.total_b : m.total_a) : 0;
  const sig = await sendMemo(resultMemo({ id, status: d.status, winner: d.winner, scoreA: sa, scoreB: sb, timeA: ta, timeB: tb, seed: m.seed!, salt: m.salt! }), "result");
  const why = d.status === STATUS.SETTLED ? null : reason ?? (m.total_a === 0 || m.total_b === 0 ? "one side had no bets, everyone refunded" : "same tasks solved in the same time, everyone refunded");
  db.transaction(() => {
    db.prepare(`UPDATE markets SET status = ?, winner = ?, fee = ?, settled_ts = ?, settle_sig = ?, run_state = ?, run_error = ?, score_a = ?, score_b = ?, time_a = ?, time_b = ?, burn = ? WHERE id = ?`)
      .run(d.status, d.winner, d.fee, now(), sig, d.status === STATUS.SETTLED ? "settled" : "voided", why, sa, sb, ta, tb, burn, id);
    const ps = db.prepare("SELECT user, amount_a, amount_b FROM positions WHERE market_id = ?").all(id) as { user: string; amount_a: number; amount_b: number }[];
    const set = db.prepare("UPDATE positions SET payout = ?, prize = ? WHERE market_id = ? AND user = ?");
    for (const p of ps) {
      if (token) {
        const r = tokenPayout(d.status, d.winner, m.total_a, m.total_b, m.prize ?? 0, p.amount_a, p.amount_b);
        set.run(r.tokens, r.prize, id, p.user);
      } else set.run(Number(payoutFor(d.status, d.winner, BigInt(m.total_a), BigInt(m.total_b), BigInt(d.fee), BigInt(p.amount_a), BigInt(p.amount_b))), 0, id, p.user);
    }
  })();
  log("runner", `#${id} ${d.status === STATUS.SETTLED ? `settled, winner ${["", m.model_a, m.model_b][d.winner]}, fee ${(d.fee / 1e9).toFixed(4)} SOL` : `refunded (${why})`} ${sig}`);
  return d.status;
}

/** Refund a duel now (admin, or a duel stuck past its window). The seed and salt are revealed. */
export async function voidDuel(id: number, reason: string) {
  const m = getMarket(id);
  if (!m || m.status !== STATUS.OPEN) throw new Error("duel is not open");
  if (busy.has(id)) throw new Error("duel is being run right now, try again in a moment");
  busy.add(id);
  try { return await finalize(id, m.score_a, m.score_b, m.time_a, m.time_b, true, reason); }
  finally { busy.delete(id); }
}

const busy = new Set<number>();
const errAt = new Map<number, number>();

async function runSide(m: MarketRow, tasks: Task[], side: number, deadlineMs: number, maxTokens: number) {
  const key = side === SIDE_A ? m.model_a : m.model_b;
  const model = modelByKey(key);
  const done = new Set((db.prepare("SELECT task_id FROM results WHERE market_id = ? AND side = ? AND api_error IS NULL").all(m.id, side) as { task_id: string }[]).map((r) => r.task_id));
  const save = db.prepare(`INSERT INTO results (market_id, task_id, side, kind, template, output, extracted, passed, detail, latency_ms, tokens, api_error, timed_out, graded_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(market_id, task_id, side) DO UPDATE SET output=excluded.output, extracted=excluded.extracted, passed=excluded.passed,
    detail=excluded.detail, latency_ms=excluded.latency_ms, tokens=excluded.tokens, api_error=excluded.api_error, timed_out=excluded.timed_out, graded_ts=excluded.graded_ts`);
  // every task is sent at once, so both models face the same clock
  await Promise.all(tasks.filter((t) => !done.has(t.id)).map(async (t) => {
    const r = model ? await ask(model.openrouter, t.prompt, deadlineMs, maxTokens, m.id) : { text: "", latencyMs: 0, tokens: 0, apiError: `unknown model key ${key}`, timedOut: false, usd: 0 };
    const g = r.apiError ? { passed: false, detail: `API: ${r.apiError}`, extracted: "" } : r.timedOut ? { passed: false, detail: "timed out", extracted: "" } : await grade(t, r.text);
    save.run(m.id, t.id, side, t.kind, t.template, r.text.slice(0, 20000), g.extracted.slice(0, 8000), g.passed ? 1 : 0, g.detail, r.latencyMs, r.tokens, r.apiError, r.timedOut ? 1 : 0, now());
    const sc = (db.prepare("SELECT SUM(CASE WHEN side=1 AND passed=1 THEN 1 ELSE 0 END) a, SUM(CASE WHEN side=2 AND passed=1 THEN 1 ELSE 0 END) b FROM results WHERE market_id = ?").get(m.id) as { a: number; b: number });
    db.prepare("UPDATE markets SET score_a = ?, score_b = ? WHERE id = ? AND status = 0").run(sc.a ?? 0, sc.b ?? 0, m.id);
    announce("grading", m.id);
  }));
}

/** What happens at lock time, from the bets alone. Pure.
 *  run: both sides have at least one bet, so the models are asked.
 *  refund: only one side has bets, nobody to win from, so everyone is refunded and no model is called.
 *  empty: no bets at all, nothing is called and nothing is written on chain. */
export function gate(totalA: number, totalB: number): "run" | "refund" | "empty" {
  if (totalA > 0 && totalB > 0) return "run";
  return totalA > 0 || totalB > 0 ? "refund" : "empty";
}

export async function runDuel(id: number) {
  if (busy.has(id)) return;
  let m = getMarket(id);
  if (!m || !m.seed || !m.salt || m.status !== STATUS.OPEN || now() < m.lock_ts) return;
  busy.add(id);
  try {
    // the AI only runs when both sides have money in it
    // checked until the first model call is made (also after an error retry), never after
    const started = db.prepare("SELECT 1 FROM results WHERE market_id = ? LIMIT 1").get(id);
    if (!started && (m.run_state === "pending" || m.run_state === "error")) {
      await syncBets(); // every bet that landed before the lock is booked
      m = getMarket(id)!;
      if (m.status !== STATUS.OPEN) return;
      const g = gate(m.total_a, m.total_b);
      if (g === "empty") {
        db.prepare("UPDATE markets SET status = ?, winner = 0, fee = 0, settled_ts = ?, run_state = 'voided', run_error = ? WHERE id = ? AND status = 0")
          .run(STATUS.VOIDED, now(), "no bets, the models were not run", id);
        log("runner", `#${id} no bets, skipped (no model calls)`);
        announce("settled", id);
        return;
      }
      if (g === "refund") {
        await finalize(id, 0, 0, 0, 0, false, `only ${m.total_a > 0 ? "side A" : "side B"} had bets, the models were not run, everyone refunded`);
        announce("settled", id);
        return;
      }
    }
    const laneKey = m.lane;
    const lane = lanesConfig().lanes.find((l) => l.key === laneKey) ?? laneByMinutes(m.duration);
    const windowSec = m.duration * 60;
    // answers must be in before the window ends (keep ~20s for grading + settlement)
    const deadlineMs = Math.max(Date.now() + 30_000, (m.lock_ts + windowSec - 20) * 1000);
    const maxTokens = lane?.maxTokens ?? 8000;
    db.prepare("UPDATE markets SET run_state = 'running', run_error = NULL WHERE id = ?").run(id);
    announce("running", id);
    log("runner", `#${id} ${m.model_a} vs ${m.model_b}: ${m.task_count} sealed tasks, ${m.duration}-min window`);
    const tasks = generateTasks(fromHex(m.seed!), m.task_count);
    await Promise.all([runSide(m, tasks, SIDE_A, deadlineMs, maxTokens), runSide(m, tasks, SIDE_B, deadlineMs, maxTokens)]);

    const rows = db.prepare("SELECT * FROM results WHERE market_id = ?").all(id) as ResultRow[];
    const of = (s: number) => rows.filter((r) => r.side === s);
    const score = (s: number) => of(s).filter((r) => r.passed).length;
    const time = (s: number) => of(s).reduce((t, r) => t + (r.latency_ms || 0), 0);
    const apiErr = (s: number) => of(s).filter((r) => r.api_error).length;
    const lost = (s: number) => of(s).filter((r) => r.api_error || r.timed_out).length;
    const sa = score(SIDE_A), sb = score(SIDE_B), ta = time(SIDE_A), tb = time(SIDE_B);
    db.prepare("UPDATE markets SET run_state = 'graded', score_a = ?, score_b = ?, time_a = ?, time_b = ? WHERE id = ?").run(sa, sb, ta, tb, id);
    log("runner", `#${id} graded ${sa}-${sb} (time ${(ta / 1000).toFixed(1)}s / ${(tb / 1000).toFixed(1)}s, api errors ${apiErr(SIDE_A)}/${apiErr(SIDE_B)})`);

    noteDuelHealth(m.model_a, apiErr(SIDE_A), m.task_count);
    noteDuelHealth(m.model_b, apiErr(SIDE_B), m.task_count);
    const limit = Math.max(1, Math.ceil((m.task_count * env.voidIfApiFailuresPct) / 100));
    const broken = apiErr(SIDE_A) >= limit || apiErr(SIDE_B) >= limit || (lost(SIDE_A) >= m.task_count / 2 && lost(SIDE_B) >= m.task_count / 2);
    await finalize(id, sa, sb, ta, tb, broken, broken ? "model API failures, everyone refunded" : null);
    announce("settled", id);
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 300);
    db.prepare("UPDATE markets SET run_state = 'error', run_error = ? WHERE id = ?").run(msg, id);
    errAt.set(id, now());
    log("runner", `#${id} error: ${msg}`);
  } finally {
    busy.delete(id);
  }
}

/** Every 2s: start any duel whose betting just locked. Settlement errors retry every minute. */
export function startRunner() {
  const tick = () => {
    // a duel still unsettled long after its window (server was down, models kept failing) is refunded
    const stuck = db.prepare("SELECT id FROM markets WHERE status = 0 AND onchain = 1 AND lock_ts + duration * 60 + ? < ?").all(env.voidAfterMin * 60, now()) as { id: number }[];
    for (const s of stuck) {
      if (busy.has(s.id) || now() - (errAt.get(s.id) ?? 0) < 60) continue;
      voidDuel(s.id, "not settled in time, everyone refunded").catch((e) => { errAt.set(s.id, now()); log("runner", `#${s.id} void failed (retry in 1 min): ${String((e as Error).message).split("\n")[0]}`); });
    }
    const due = db.prepare("SELECT * FROM markets WHERE status = 0 AND onchain = 1 AND seed IS NOT NULL AND lock_ts <= ? AND run_state IN ('pending','running','graded','error')").all(now()) as MarketRow[];
    for (const m of due) {
      if (m.run_state === "error" && now() - (errAt.get(m.id) ?? 0) < 60) continue;
      void runDuel(m.id);
    }
  };
  setInterval(tick, 2_000);
  tick();
}
