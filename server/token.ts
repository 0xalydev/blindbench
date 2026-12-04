// $BLINDBENCH holder duels. A token duel takes bets in the project token instead of SOL:
//  - winners get their tokens back plus a share of a SOL prize (paid from the dev claim wallet, which
//    receives the pump.fun creator fees), split by how many tokens each winner staked
//  - every token on the losing side is burned
//  - a refund (one side empty, tie, broken models) returns every token and burns nothing
// The pool wallet holds the staked tokens in its own token account, so it can return or burn them.
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createBurnCheckedInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { db } from "./db.ts";
import { env, pool, topupSource } from "./env.ts";
import { connection, sendTx } from "./chain.ts";
import { log } from "./bus.ts";

export interface TokenInfo { mint: PublicKey; program: PublicKey; decimals: number }
let info: TokenInfo | null = null;

/** Mint, token program (Token or Token-2022, read from the chain) and decimals. Null when TOKEN_CA is empty. */
export async function tokenInfo(): Promise<TokenInfo | null> {
  if (info) return info;
  if (!env.tokenCa) return null;
  const mint = new PublicKey(env.tokenCa);
  const acc = await connection.getParsedAccountInfo(mint);
  const v = acc.value as { owner: PublicKey; data: { parsed?: { info?: { decimals?: number } } } } | null;
  if (!v) throw new Error(`TOKEN_CA ${env.tokenCa} not found on ${env.cluster}`);
  const decimals = v.data?.parsed?.info?.decimals;
  if (typeof decimals !== "number") throw new Error(`TOKEN_CA ${env.tokenCa} is not a token mint`);
  info = { mint, program: v.owner, decimals };
  return info;
}
/** Set the token directly (tests). */
export const setTokenInfo = (t: TokenInfo | null) => { info = t; };
/** Same, only if already loaded (for pure code paths). */
export const tokenInfoSync = () => info;

export const ataOf = (owner: PublicKey, t: TokenInfo) => getAssociatedTokenAddressSync(t.mint, owner, true, t.program);
export const poolTokenAccount = (t: TokenInfo) => ataOf(pool().publicKey, t);
export const toUnits = (tokens: number, t: TokenInfo) => Math.round(tokens * 10 ** t.decimals);

/** The pool wallet's token account must exist before anyone can send tokens to it. */
export async function ensurePoolTokenAccount(): Promise<string | null> {
  const t = await tokenInfo();
  if (!t) return null;
  const ata = poolTokenAccount(t);
  if (await connection.getAccountInfo(ata)) return ata.toBase58();
  const p = pool();
  const sig = await sendTx([createAssociatedTokenAccountIdempotentInstruction(p.publicKey, ata, p.publicKey, t.mint, t.program)], [p], "pool token account");
  log("token", `pool token account ${ata.toBase58()} created ${sig}`);
  return ata.toBase58();
}

/** Instructions: return tokens from the pool's token account to each owner's own token account (created if missing). */
export function tokenSendIxs(items: { to: string; amount: number }[], t: TokenInfo): TransactionInstruction[] {
  const p = pool().publicKey, src = poolTokenAccount(t);
  const out: TransactionInstruction[] = [];
  for (const it of items) {
    const owner = new PublicKey(it.to), dst = ataOf(owner, t);
    out.push(createAssociatedTokenAccountIdempotentInstruction(p, dst, owner, t.mint, t.program));
    out.push(createTransferCheckedInstruction(src, t.mint, dst, p, BigInt(it.amount), t.decimals, [], t.program));
  }
  return out;
}
/** Instruction: send tokens back to the exact token account they came from (bad bets). */
export function tokenRefundIxs(items: { to: string; amount: number }[], t: TokenInfo): TransactionInstruction[] {
  const p = pool().publicKey, src = poolTokenAccount(t);
  return items.map((it) => createTransferCheckedInstruction(src, t.mint, new PublicKey(it.to), p, BigInt(it.amount), t.decimals, [], t.program));
}
export const burnIx = (amount: number, t: TokenInfo) =>
  createBurnCheckedInstruction(poolTokenAccount(t), t.mint, pool().publicKey, BigInt(amount), t.decimals, [], t.program);

/** Wallet that pays the SOL prizes: the dev claim wallet (TOPUP_SOURCE_KEYPAIR), which receives the creator fees. */
export const prizeWallet = () => topupSource();

/** SOL promised to token duels and not paid yet (open duels' prizes + booked unpaid prize shares). */
export function prizesOwed(): number {
  const q = (sql: string) => (db.prepare(sql).get() as { v: number | null }).v ?? 0;
  return q("SELECT SUM(prize) AS v FROM markets WHERE currency = 'token' AND status = 0")
    + q("SELECT SUM(p.prize) AS v FROM positions p JOIN markets m ON m.id = p.market_id WHERE m.currency = 'token' AND m.status != 0 AND p.prize > 0 AND p.prize_sig IS NULL");
}

/** Prize for a new token duel: HOLDER_PRIZE_SOL if the prize wallet can cover it on top of what it already owes, else 0. */
export async function prizeForNewDuel(): Promise<number> {
  const want = Math.round(env.holderPrizeSol * 1e9);
  if (want <= 0 || !env.topupSourceKeypair) return 0;
  try {
    const bal = await connection.getBalance(prizeWallet().publicKey);
    const keep = Math.round(env.topupKeepSol * 1e9);
    return bal - keep - prizesOwed() >= want ? want : 0;
  } catch { return 0; }
}
