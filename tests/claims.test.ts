import { test } from "node:test";
import assert from "node:assert/strict";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { claimedIn, PUMP_FEE_PROGRAM, splitClaim, tokensGained } from "../server/claims.ts";

const CLAIM = "9vKa22YZSRRchaKLVwR1f6uZFdqDBYib3fuKrRz5oszn";
const SOCIAL = "3uUrfGys2Ea5s4WCGpd6AdqVcZsgyGUrGzApMd6JHir6";
const OTHER = "HSahi1MuCrnic1j4ZzmqWMQchRCj1gepgQgvKtAeycQU";
const MINT = "4vtjhBXSSVf8hgHf6H16vYBuTok3MvzB6gJRb4VBpump";

const key = (k: string) => ({ pubkey: { toBase58: () => k } });
const tx = (keys: string[], pre: number[], post: number[], fee = 5000, err: unknown = null, preTok: unknown[] = [], postTok: unknown[] = []) =>
  ({ meta: { err, fee, preBalances: pre, postBalances: post, preTokenBalances: preTok, postTokenBalances: postTok }, transaction: { message: { accountKeys: keys.map(key) } } }) as unknown as ParsedTransactionWithMeta;

test("split is 50 / 30 / 20 and adds up", () => {
  assert.deepEqual(splitClaim(1_000_000_000), { treasury: 500_000_000, llm: 300_000_000, buyback: 200_000_000 });
  const s = splitClaim(3_380_624_998);
  assert.equal(s.treasury + s.llm + s.buyback, 3_380_624_998);
  assert.equal(s.llm, 1_014_187_499);
  assert.equal(s.buyback, 676_124_999);
});

test("a pump.fun fee claim into the claim wallet is counted, nothing else", () => {
  // claim signed by the claim wallet (pays the fee): 3.38 SOL in, 5000 lamports fee out
  assert.equal(claimedIn(tx([CLAIM, SOCIAL, PUMP_FEE_PROGRAM], [1e9, 4e9, 1], [1e9 + 3_380_624_998 - 5000, 4e9 - 3_380_624_998, 1]), CLAIM), 3_380_624_998);
  // claim paid for by someone else
  assert.equal(claimedIn(tx([OTHER, CLAIM, PUMP_FEE_PROGRAM], [1e9, 1e9, 1], [1e9 - 5000, 1.5e9, 1]), CLAIM), 5e8);
  // a plain SOL transfer (no fee program) is not a claim
  assert.equal(claimedIn(tx([OTHER, CLAIM], [2e9, 1e9], [1e9, 2e9]), CLAIM), 0);
  // the split going out is not a claim
  assert.equal(claimedIn(tx([CLAIM, OTHER, PUMP_FEE_PROGRAM], [2e9, 0, 1], [1e9, 1e9, 1]), CLAIM), 0);
  // failed transaction
  assert.equal(claimedIn(tx([OTHER, CLAIM, PUMP_FEE_PROGRAM], [1e9, 1e9, 1], [1e9, 1.5e9, 1], 5000, { InstructionError: [0, "x"] }), CLAIM), 0);
});

test("tokens bought are read from the token balance change", () => {
  const bal = (amount: string) => ({ owner: CLAIM, mint: MINT, uiTokenAmount: { amount } });
  assert.equal(tokensGained(tx([], [], [], 0, null, [], [bal("5000000")]), CLAIM, MINT), 5_000_000);
  assert.equal(tokensGained(tx([], [], [], 0, null, [bal("1000")], [bal("7000")]), CLAIM, MINT), 6000);
  assert.equal(tokensGained(tx([], [], [], 0, null, [bal("7000")], [bal("7000")]), CLAIM, MINT), 0);
});
