import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";

process.env.DB_PATH = path.join(os.tmpdir(), `bb-rewards-${process.pid}-${Date.now()}.db`);
const { db, now } = await import("../server/db.ts");
const R = await import("../server/rewards.ts");
const SIG = await import("../server/sig.ts");
const SOC = await import("../server/social.ts");

const L = 1_000_000_000;
const sign = (kp: Keypair, msg: string) => {
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.slice(0, 32))]), format: "der", type: "pkcs8" });
  return bs58.encode(crypto.sign(null, Buffer.from(msg, "utf8"), key));
};
let nextId = 1;
function market(o: { status: number; a: number; b: number; fee: number; settled: number }) {
  const id = nextId++;
  db.prepare(`INSERT INTO markets (id, model_a, model_b, lock_ts, total_a, total_b, status, winner, fee, settled_ts, onchain, duration, lane)
    VALUES (?, 'x', 'y', ?, ?, ?, ?, 1, ?, ?, 1, 5, '5m')`).run(id, o.settled - 300, o.a, o.b, o.status, o.fee, o.settled);
  return id;
}
const pos = (m: number, user: string, a: number, b: number, firstTs: number) =>
  db.prepare("INSERT INTO positions (market_id, user, amount_a, amount_b, first_ts) VALUES (?, ?, ?, ?, ?)").run(m, user, a, b, firstTs);
const get = (m: number, user: string, kind: string) => (db.prepare("SELECT lamports FROM rewards WHERE market_id = ? AND user = ? AND kind = ?").get(m, user, kind) as { lamports: number } | undefined)?.lamports ?? 0;

test("wallet signatures: right wallet passes, wrong wallet or edited text fails", () => {
  const kp = Keypair.generate(), other = Keypair.generate();
  const msg = SIG.commentMessage(7, 1000, "hello");
  const s = sign(kp, msg);
  assert.equal(SIG.verifyWalletSig(kp.publicKey.toBase58(), msg, s), true);
  assert.equal(SIG.verifyWalletSig(other.publicKey.toBase58(), msg, s), false);
  assert.equal(SIG.verifyWalletSig(kp.publicKey.toBase58(), SIG.commentMessage(7, 1000, "hellO"), s), false);
  assert.equal(SIG.isPubkey("not-a-key"), false);
});

test("referral sign-up rules and fee-funded referral rewards", () => {
  const t = now();
  const ref = Keypair.generate(), up = Keypair.generate(), user = Keypair.generate(), whale = Keypair.generate();
  const [U, RF, UP, W] = [user, ref, up].map((k) => k.publicKey.toBase58()).concat(whale.publicKey.toBase58());
  const cfg = R.rewardsConfig();

  // referrers need lifetime settled volume >= minReferrerVolumeSol
  const big = market({ status: 1, a: 300 * L, b: 300 * L, fee: 18 * L, settled: t - 5 * 86400 });
  pos(big, RF, 200 * L, 0, t - 6 * 86400); pos(big, UP, 0, 200 * L, t - 6 * 86400); pos(big, W, 100 * L, 100 * L, t - 6 * 86400);

  // up invites ref (ref is an old wallet -> refused), then a fresh user joins via ref
  const ts = t;
  assert.deepEqual(R.registerReferral({ user: RF, referrer: UP, ts, signature: sign(ref, SIG.referralMessage(RF, UP, ts)) }), { error: "only new wallets can join with a referral link" });
  db.prepare("INSERT INTO referrals (user, referrer, ts) VALUES (?, ?, ?)").run(RF, UP, t - 10 * 86400); // pretend it was before
  assert.deepEqual(R.registerReferral({ user: U, referrer: U, ts, signature: "x" }), { error: "you cannot refer yourself" });
  assert.deepEqual(R.registerReferral({ user: U, referrer: RF, ts, signature: sign(ref, SIG.referralMessage(U, RF, ts)) }), { error: "signature does not match the wallet" });
  assert.deepEqual(R.registerReferral({ user: U, referrer: RF, ts: ts - 900, signature: sign(user, SIG.referralMessage(U, RF, ts - 900)) }), { error: "signature expired, try again" });
  assert.deepEqual(R.registerReferral({ user: U, referrer: RF, ts, signature: sign(user, SIG.referralMessage(U, RF, ts)) }), { ok: true });
  assert.deepEqual(R.registerReferral({ user: U, referrer: UP, ts, signature: sign(user, SIG.referralMessage(U, UP, ts)) }), { error: "this wallet already has a referrer" });

  // the user bets 10 SOL in a 100 SOL pool that settles with a 3 SOL fee -> generated 0.3 SOL of fee
  const m = market({ status: 1, a: 60 * L, b: 40 * L, fee: 3 * L, settled: t + 60 });
  pos(m, U, 10 * L, 0, t + 10); pos(m, W, 50 * L, 40 * L, t + 10);
  R.accrueMarket(db.prepare("SELECT * FROM markets WHERE id = ?").get(m) as any, cfg);
  const feeGenU = Math.floor((3 * L * 10) / 100);
  assert.equal(get(m, RF, "ref1"), Math.floor(feeGenU * cfg.referral.directPct / 100)); // 10%
  assert.equal(get(m, UP, "ref2"), Math.floor(feeGenU * cfg.referral.indirectPct / 100)); // 5%
  // a wallet without a referrer earns and gives nothing
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM rewards WHERE market_id = ? AND source = ?").get(m, W) as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM rewards WHERE kind NOT IN ('ref1', 'ref2')").get() as { n: number }).n, 0);
  // everything paid comes out of the fee and stays below it
  const total = (db.prepare("SELECT SUM(lamports) AS v FROM rewards WHERE market_id = ?").get(m) as { v: number }).v;
  assert.ok(total < 3 * L);
  // idempotent
  assert.equal(R.accrueMarket(db.prepare("SELECT * FROM markets WHERE id = ?").get(m) as any, cfg), 0);

  // refunded duels pay no fee, so no rewards
  const v = market({ status: 2, a: 5 * L, b: 0, fee: 0, settled: t + 120 });
  pos(v, U, 5 * L, 0, t + 100);
  R.accrueMarket(db.prepare("SELECT * FROM markets WHERE id = ?").get(v) as any, cfg);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM rewards WHERE market_id = ?").get(v) as { n: number }).n, 0);

  // after the referral window the referrer earns nothing from this wallet
  const late = market({ status: 1, a: 10 * L, b: 10 * L, fee: 0.6 * L, settled: t + (cfg.referral.windowDays + 1) * 86400 });
  pos(late, U, 10 * L, 0, t + 200); pos(late, W, 0, 10 * L, t + 200);
  R.accrueMarket(db.prepare("SELECT * FROM markets WHERE id = ?").get(late) as any, cfg);
  assert.equal(get(late, RF, "ref1"), 0);

  const view = R.rewardsView(RF);
  assert.equal(view.referrals.length, 1);
  assert.equal(view.indirectCount, 0);
  assert.equal(R.rewardsView(UP).indirectCount, 1);
  assert.equal(view.pending, get(m, RF, "ref1"));
});

test("only holders can comment, and the series strip lists neighbouring windows", () => {
  const t = now();
  const kp = Keypair.generate(), outsider = Keypair.generate();
  const W = kp.publicKey.toBase58();
  const ids = [0, 1, 2].map((i) => market({ status: i < 2 ? 1 : 0, a: L, b: L, fee: 0, settled: t - 3000 + i * 300 }));
  pos(ids[1], W, L, 0, t - 3000);
  const ts = now();
  const body = "GPT has this one";
  const r = SOC.postComment(ids[1], { user: outsider.publicKey.toBase58(), body, ts, signature: sign(outsider, SIG.commentMessage(ids[1], ts, body)) });
  assert.equal((r as any).status, 403);
  assert.deepEqual(Object.keys(SOC.postComment(ids[1], { user: W, body, ts, signature: sign(kp, SIG.commentMessage(ids[1], ts, body)) })), ["ok", "id"]);
  assert.equal((SOC.postComment(ids[1], { user: W, body: "again", ts, signature: sign(kp, SIG.commentMessage(ids[1], ts, "again")) }) as any).status, 429);
  const list = SOC.comments(ids[1]);
  assert.equal(list.length, 1);
  assert.equal(list[0].holdA, L);
  assert.deepEqual(SOC.holders(ids[1]).a, [{ user: W, amount: L }]);
  const s = SOC.series(db.prepare("SELECT * FROM markets WHERE id = ?").get(ids[1]) as any);
  const mine = s.items.map((x) => x.id).filter((x) => ids.includes(x));
  assert.deepEqual(mine, ids);
});
