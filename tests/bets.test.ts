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
const { decide, gate, tokenPayout } = await import("../server/runner.ts");
const TK = await import("../server/token.ts");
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
  assert.deepEqual(B.readBetTx(tx({ memos: ["bb1 bet 3 A"] }), POOL), { from: "U", lamports: L, asset: "sol", src: null, bet: { marketId: 3, side: 1 }, long: null, problem: null });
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

// ---------------- holder duels (bets in the project token) ----------------
const MINT = Keypair.generate().publicKey;
const T = 1_000_000; // 1 token = 10^6 base units
const POOLTOK = Keypair.generate().publicKey.toBase58();
const ttx = (o: { owner?: string; src?: string; amount?: number; memos?: string[]; to?: string; withSol?: boolean }) => ({
  slot: 100, blockTime: now(), meta: { err: null },
  transaction: { message: { instructions: [
    { program: "spl-token-2022", parsed: { type: "transferChecked", info: { source: o.src ?? "SRC", destination: o.to ?? POOLTOK, mint: MINT.toBase58(), authority: o.owner ?? "H", tokenAmount: { amount: String(o.amount ?? 50_000 * T), decimals: 6 } } } },
    ...(o.withSol ? [{ program: "system", parsed: { type: "transfer", info: { source: o.owner ?? "H", destination: POOL, lamports: L } } }] : []),
    ...(o.memos ?? []).map((m) => ({ program: "spl-memo", parsed: m })),
  ] } },
}) as any;

test("reading a token bet", () => {
  const tok = { account: POOLTOK };
  assert.deepEqual(B.readBetTx(ttx({ memos: ["bb1 bet 5 B"] }), POOL, tok), { from: "H", lamports: 50_000 * T, asset: "token", src: "SRC", bet: { marketId: 5, side: 2 }, long: null, problem: null });
  assert.equal(B.readBetTx(ttx({ memos: ["bb1 bet 5 B"] }), POOL, null), null); // token bets off: not money in
  assert.equal(B.readBetTx(ttx({ to: "other", memos: ["bb1 bet 5 B"] }), POOL, tok), null);
  assert.equal(B.readBetTx(ttx({ memos: ["bb1 bet 5 B"], withSol: true }), POOL, tok)!.problem, "SOL and tokens in one transaction");
});

test("token bets only count in holder duels", () => {
  TK.setTokenInfo({ mint: MINT, program: MINT, decimals: 6 });
  const t = now();
  db.prepare("INSERT INTO markets (id, model_a, model_b, lock_ts, onchain, duration, lane, status, currency, prize) VALUES (5, 'x', 'y', ?, 1, 15, 'hold', 0, 'token', ?)").run(t + 100, 0.02 * L);
  const tok = { account: POOLTOK };
  const tbet = (sig: string, o: Parameters<typeof ttx>[0]) => B.applyBet(sig, B.readBetTx(ttx(o), POOL, tok)!, t, 1);
  assert.equal(tbet("t1", { owner: "H1", amount: 50_000 * T, memos: ["bb1 bet 5 A"] }), "ok");
  assert.equal(tbet("t2", { owner: "H2", amount: 150_000 * T, memos: ["bb1 bet 5 B"] }), "ok");
  assert.equal(tbet("t3", { owner: "H3", amount: 5_000 * T, memos: ["bb1 bet 5 A"] }), "refund"); // below 10,000 token minimum
  assert.equal(tbet("t4", { owner: "H3", amount: 500 * T, memos: ["bb1 bet 5 A"] }), "kept"); // dust below TOKEN_REFUND_MIN
  assert.equal(tbet("t5", { owner: "H3", amount: 50_000 * T, memos: ["bb1 bet 1 A"] }), "refund"); // SOL duel takes no tokens
  const bet = B.applyBet("t6", B.readBetTx(tx({ from: "H4", lamports: L, memos: ["bb1 bet 5 A"] }), POOL)!, t, 1);
  assert.equal(bet, "refund"); // holder duel takes no SOL
  assert.deepEqual(db.prepare("SELECT total_a, total_b FROM markets WHERE id = 5").get(), { total_a: 50_000 * T, total_b: 150_000 * T });
  assert.equal((db.prepare("SELECT src FROM bets WHERE sig = 't3'").get() as any).src, "SRC"); // token refunds go back to the sending account
  // SOL owed is unchanged by token stakes: earlier 10.005 SOL + the 1 SOL sent to the holder duel
  assert.equal(liabilities(), 6 * L + 4 * L + 0.005 * L + L);
});

test("holder duel payouts: tokens back + SOL prize to winners, losers burned", () => {
  const S = P.STATUS;
  // B wins: B stakers get their tokens back and share the prize by stake; A tokens are burned
  assert.deepEqual(tokenPayout(S.SETTLED, P.SIDE_B, 50, 150, 0.02 * L, 0, 100), { tokens: 100, prize: Math.floor(0.02 * L * 100 / 150) });
  assert.deepEqual(tokenPayout(S.SETTLED, P.SIDE_B, 50, 150, 0.02 * L, 50, 0), { tokens: 0, prize: 0 });
  assert.deepEqual(tokenPayout(S.SETTLED, P.SIDE_B, 50, 150, 0.02 * L, 10, 20), { tokens: 20, prize: Math.floor(0.02 * L * 20 / 150) }); // its 10 on A are burned
  // refund: every token back, no prize
  assert.deepEqual(tokenPayout(S.VOIDED, 0, 50, 150, 0.02 * L, 10, 20), { tokens: 30, prize: 0 });
  // prize shares never exceed the prize
  const shares = [30, 70, 50].map((x) => tokenPayout(S.SETTLED, P.SIDE_A, 150, 10, 0.02 * L, x, 0).prize);
  assert.ok(shares.reduce((a, b) => a + b, 0) <= 0.02 * L);
  TK.setTokenInfo(null);
});

// ---------------- weekly long markets ----------------
test("weekly market: bets, winner and payouts", async () => {
  const LG = await import("../server/long.ts");
  const t = now();
  db.prepare("INSERT INTO long_markets (id, kind, title, options, open_ts, lock_ts, end_ts, status, onchain) VALUES (900, 'weekly_top', 't', ?, ?, ?, ?, 0, 1)")
    .run(JSON.stringify(["x", "y", "z"]), t - 100, t + 1000, t + 5000);
  const r = B.readBetTx(tx({ from: "L1", lamports: 2 * L, memos: ["bb1 long 900 1"] }), POOL)!;
  assert.deepEqual(r.long, { marketId: 900, option: 1 });
  assert.equal(r.bet, null);
  assert.equal(B.applyBet("l1", r, t, 1), "ok");
  assert.equal(B.applyBet("l2", B.readBetTx(tx({ from: "L2", lamports: L, memos: ["bb1 long 900 2"] }), POOL)!, t, 1), "ok");
  assert.equal(B.applyBet("l3", B.readBetTx(tx({ from: "L3", lamports: L, memos: ["bb1 long 900 7"] }), POOL)!, t, 1), "refund"); // no option 7
  assert.equal(B.applyBet("l4", B.readBetTx(tx({ from: "L3", lamports: L, memos: ["bb1 long 900 1"] }), POOL)!, t + 1000, 1), "refund"); // after lock
  assert.equal(B.applyBet("l5", B.readBetTx(tx({ from: "L3", lamports: L, memos: ["bb1 long 900 1", "bb1 bet 1 A"] }), POOL)!, t, 1), "refund"); // two memos
  assert.deepEqual(db.prepare("SELECT user, option, amount FROM long_positions WHERE market_id = 900 ORDER BY user").all(), [{ user: "L1", option: 1, amount: 2 * L }, { user: "L2", option: 2, amount: L }]);
  // most wins takes it; tie on wins -> fewer losses; still tied or no wins -> refund
  assert.equal(P.longWinner([3, 5, 1], [2, 2, 0]), 1);
  assert.equal(P.longWinner([5, 5, 1], [3, 2, 0]), 1);
  assert.equal(P.longWinner([5, 5, 1], [2, 2, 0]), null);
  assert.equal(P.longWinner([0, 0, 0], [1, 1, 1]), null);
  // parimutuel: winners share pool - fee
  const totals = [0, 2 * L, L], fee = 0.09 * L;
  assert.equal(LG.longPayout(P.STATUS.SETTLED, 1, totals, fee, 1, 2 * L), 3 * L - fee);
  assert.equal(LG.longPayout(P.STATUS.SETTLED, 1, totals, fee, 2, L), 0);
  assert.equal(LG.longPayout(P.STATUS.VOIDED, -1, totals, 0, 2, L), L);
});
