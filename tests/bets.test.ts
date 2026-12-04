import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { Keypair } from "@solana/web3.js";

process.env.DB_PATH = path.join(os.tmpdir(), `bb-bets-${process.pid}-${Date.now()}.db`);
const TREASURY = Keypair.generate().publicKey.toBase58();
process.env.TREASURY_WALLET = TREASURY;
process.env.MIN_BET_SOL = "0.01";
process.env.REFUND_MIN_SOL = "0.001";
const { db, now } = await import("../server/db.ts");
const B = await import("../server/bets.ts");
const { decide, gate } = await import("../server/runner.ts");
const { liabilities } = await import("../server/transfers.ts");
const P = await import("../shared/protocol.ts");

const L = 1_000_000_000;
const POOL = Keypair.generate().publicKey.toBase58();
const tx = (o: { from?: string; to?: string; lamports?: number; memos?: string[]; transfers?: number; err?: unknown; blockTime?: number }) => ({
  slot: 100, blockTime: o.blockTime ?? now(), meta: { err: o.err ?? null },
  transaction: { message: { instructions: [
    ...Array.from({ length: o.transfers ?? 1 }, () => ({ program: "system", parsed: { type: "transfer", info: { source: o.from ?? "U", destination: o.to ?? POOL, lamports: o.lamports ?? L } } })),
    ...(o.memos ?? []).map((m) => ({ program: "spl-memo", parsed: m })),
  ] } },
}) as any;

test("memo formats round-trip", () => {
  assert.deepEqual(P.parseBetMemo(P.betMemo(42, P.SIDE_B)), { marketId: 42, side: P.SIDE_B });
  assert.equal(P.parseBetMemo("bb1 bet 42 C"), null);
  const open = { id: 7, lockTs: 1_800_000_300, minutes: 5, tasks: 10, modelA: "gpt-6.2-sol", modelB: "gemini-4-neon", commitment: "ab".repeat(32) };
  assert.deepEqual(P.parseOpenMemo(P.openMemo(open)), open);
  const res = { id: 7, status: P.STATUS.SETTLED as number, winner: 2, scoreA: 6, scoreB: 7, timeA: 51000, timeB: 49000, seed: "01".repeat(32), salt: "02".repeat(32) };
  assert.deepEqual(P.parseResultMemo(P.resultMemo(res)), res);
  assert.ok(P.resultMemo(res).length < 300);
});

test("reading a bet transaction", () => {
  assert.deepEqual(B.readBetTx(tx({ memos: ["bb1 bet 3 A"] }), POOL), { from: "U", lamports: L, bet: { marketId: 3, side: 1 }, problem: null });
  assert.equal(B.readBetTx(tx({ memos: ["bb1 bet 3 A"], err: { x: 1 } }), POOL), null); // failed tx moved nothing
  assert.equal(B.readBetTx(tx({ to: "someone-else" }), POOL), null); // not money in
  assert.equal(B.readBetTx(tx({}), POOL)!.problem, "no bet memo (which duel and side?)");
  assert.equal(B.readBetTx(tx({ memos: ["bb1 bet 3 A", "bb1 bet 3 B"] }), POOL)!.problem, "more than one bet memo");
  assert.equal(B.readBetTx(tx({ memos: ["bb1 bet 3 A"], transfers: 2 }), POOL)!.problem, "more than one transfer in one bet");
});

test("bets book positions before the lock and are refunded otherwise", () => {
  const t = now();
  db.prepare("INSERT INTO markets (id, model_a, model_b, lock_ts, onchain, duration, lane, status) VALUES (1, 'x', 'y', ?, 1, 5, '5m', 0)").run(t + 100);
  db.prepare("INSERT INTO markets (id, model_a, model_b, lock_ts, onchain, duration, lane, status) VALUES (2, 'x', 'y', ?, 1, 5, '5m', 1)").run(t - 400);
  const bet = (sig: string, o: Parameters<typeof tx>[0], blockTs = t) => B.applyBet(sig, B.readBetTx(tx({ ...o, blockTime: blockTs }), POOL)!, blockTs, 1);
  assert.equal(bet("s1", { from: "W1", lamports: 2 * L, memos: ["bb1 bet 1 A"] }), "ok");
  assert.equal(bet("s2", { from: "W1", lamports: L, memos: ["bb1 bet 1 B"] }), "ok");
  assert.equal(bet("s3", { from: "W2", lamports: 3 * L, memos: ["bb1 bet 1 B"] }), "ok");
  assert.equal(bet("s1", { from: "W1", lamports: 2 * L, memos: ["bb1 bet 1 A"] }), "ok"); // same signature twice: booked once
  assert.equal(bet("late", { from: "W3", lamports: L, memos: ["bb1 bet 1 A"] }, t + 100), "refund"); // landed at the lock
  assert.equal(bet("done", { from: "W3", lamports: L, memos: ["bb1 bet 2 A"] }), "refund");
  assert.equal(bet("nomemo", { from: "W3", lamports: L }), "refund");
  assert.equal(bet("small", { from: "W3", lamports: 0.005 * L, memos: ["bb1 bet 1 A"] }), "refund"); // below the 0.01 minimum
  assert.equal(bet("dust", { from: "W3", lamports: 1000 }), "kept"); // spam below REFUND_MIN_SOL is not refunded
  assert.equal(bet("unknown", { from: "W3", lamports: L, memos: ["bb1 bet 99 A"] }), "refund");
  assert.equal(bet("topup", { from: TREASURY, lamports: L }), "deposit");
  const m = db.prepare("SELECT total_a, total_b, bettors_a, bettors_b, open_positions FROM markets WHERE id = 1").get() as any;
  assert.deepEqual(m, { total_a: 2 * L, total_b: 4 * L, bettors_a: 1, bettors_b: 2, open_positions: 2 });
  assert.deepEqual(db.prepare("SELECT amount_a, amount_b FROM positions WHERE market_id = 1 AND user = 'W1'").get(), { amount_a: 2 * L, amount_b: L });
  // owed: 6 SOL of open stakes + 4 refunds of 1 SOL + 0.005 SOL refund
  assert.equal(liabilities(), 6 * L + 4 * L + 0.005 * L);
});

test("models run only when both sides have bets", () => {
  assert.equal(gate(L, 2 * L), "run");
  assert.equal(gate(L, 0), "refund");
  assert.equal(gate(0, 3 * L), "refund");
  assert.equal(gate(0, 0), "empty");
});
test("settlement: winner, fee, refunds", () => {
  const bps = 300;
  // B solves more: settled, 3% fee of the whole pool
  assert.deepEqual(decide(2 * L, 4 * L, 5, 7, 1, 1, false, bps), { status: P.STATUS.SETTLED, winner: P.SIDE_B, fee: 0.18 * L });
  // same tasks, A faster
  assert.equal(decide(2 * L, 4 * L, 7, 7, 900, 1000, false, bps).winner, P.SIDE_A);
  // full tie, one side empty, broken models: refund, no fee
  for (const d of [decide(2 * L, 4 * L, 7, 7, 900, 900, false, bps), decide(0, 4 * L, 5, 7, 1, 1, false, bps), decide(2 * L, 4 * L, 5, 7, 1, 1, true, bps)])
    assert.deepEqual(d, { status: P.STATUS.VOIDED, winner: 0, fee: 0 });
  // winners share pool - fee, never more
  const ta = 2n * BigInt(L), tb = 4n * BigInt(L), fee = P.feeFor(ta + tb, bps);
  const w1 = P.payoutFor(P.STATUS.SETTLED, P.SIDE_B, ta, tb, fee, 2n * BigInt(L), BigInt(L)), w2 = P.payoutFor(P.STATUS.SETTLED, P.SIDE_B, ta, tb, fee, 0n, 3n * BigInt(L));
  assert.ok(w1 + w2 <= ta + tb - fee);
  assert.equal(w1 + w2, ta + tb - fee);
  assert.equal(P.payoutFor(P.STATUS.VOIDED, 0, ta, tb, 0n, 2n, 1n), 3n);
});
