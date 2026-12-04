// Shared by the server and the website. There is no smart contract: bets are plain SOL transfers to the
// pool wallet with a memo saying which duel and which side, and the server writes the seal and the result
// of every duel to Solana as memos signed by the pool wallet, so anyone can check them.
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2";
import { Buffer } from "buffer";

export const COMMIT_DOMAIN = "blindbench:v1";
export const SIDE_A = 1;
export const SIDE_B = 2;
export const STATUS = { OPEN: 0, SETTLED: 1, VOIDED: 2 } as const;
export const LAMPORTS = 1_000_000_000;
/** SPL Memo program (v2). */
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
export function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}
export function commitment(seed: Uint8Array, salt: Uint8Array): Uint8Array {
  return sha256(cat(enc.encode(COMMIT_DOMAIN), seed, salt));
}

// ---------------- memos ----------------
// bet:     "bb1 bet <marketId> <A|B>"                                    (sent by the bettor with the SOL)
// seal:    "bb1 open <id> <lockTs> <minutes> <tasks> <modelA> <modelB> <commitmentHex>"   (pool wallet, before betting)
// result:  "bb1 result <id> <settled|void> <winner 0|1|2> <scoreA> <scoreB> <timeA> <timeB> <seedHex> <saltHex>"
export const betMemo = (marketId: number, side: number) => `bb1 bet ${marketId} ${side === SIDE_A ? "A" : "B"}`;
export function parseBetMemo(s: string): { marketId: number; side: number } | null {
  const m = /^bb1 bet (\d{1,12}) ([AB])$/.exec(s.trim());
  return m ? { marketId: Number(m[1]), side: m[2] === "A" ? SIDE_A : SIDE_B } : null;
}
export interface OpenProof { id: number; lockTs: number; minutes: number; tasks: number; modelA: string; modelB: string; commitment: string }
export const openMemo = (p: OpenProof) => `bb1 open ${p.id} ${p.lockTs} ${p.minutes} ${p.tasks} ${p.modelA} ${p.modelB} ${p.commitment}`;
export function parseOpenMemo(s: string): OpenProof | null {
  const m = /^bb1 open (\d+) (\d+) (\d+) (\d+) (\S+) (\S+) ([0-9a-f]{64})$/.exec(s.trim());
  return m ? { id: +m[1], lockTs: +m[2], minutes: +m[3], tasks: +m[4], modelA: m[5], modelB: m[6], commitment: m[7] } : null;
}
export interface ResultProof { id: number; status: number; winner: number; scoreA: number; scoreB: number; timeA: number; timeB: number; seed: string; salt: string }
export const resultMemo = (r: ResultProof) =>
  `bb1 result ${r.id} ${r.status === STATUS.SETTLED ? "settled" : "void"} ${r.winner} ${r.scoreA} ${r.scoreB} ${r.timeA} ${r.timeB} ${r.seed} ${r.salt}`;
export function parseResultMemo(s: string): ResultProof | null {
  const m = /^bb1 result (\d+) (settled|void) ([012]) (\d+) (\d+) (\d+) (\d+) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(s.trim());
  return m ? { id: +m[1], status: m[2] === "settled" ? STATUS.SETTLED : STATUS.VOIDED, winner: +m[3], scoreA: +m[4], scoreB: +m[5], timeA: +m[6], timeB: +m[7], seed: m[8], salt: m[9] } : null;
}

export function memoIx(text: string, signer: PublicKey) {
  return new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: signer, isSigner: true, isWritable: false }], data: Buffer.from(enc.encode(text)) });
}

/** A bet: SOL to the pool wallet + the memo that says which duel and side it is for. */
export function betInstructions(user: PublicKey, pool: PublicKey, marketId: number, side: number, lamports: bigint) {
  return [SystemProgram.transfer({ fromPubkey: user, toPubkey: pool, lamports }), memoIx(betMemo(marketId, side), user)];
}

// ---------------- money rules ----------------
/** More tasks wins, then lower total answer time, else 0 (refund). */
export function decideWinner(scoreA: number, scoreB: number, timeA: number, timeB: number): number {
  if (scoreA !== scoreB) return scoreA > scoreB ? SIDE_A : SIDE_B;
  if (timeA !== timeB) return timeA < timeB ? SIDE_A : SIDE_B;
  return 0;
}

/** Fee on a settled pool (floor). */
export const feeFor = (pool: bigint, feeBps: number): bigint => (pool * BigInt(feeBps)) / 10_000n;

/** What one position receives: full stake back on a refund, else its share of (pool - fee) if it backed the winner. */
export function payoutFor(status: number, winner: number, totalA: bigint, totalB: bigint, fee: bigint, amountA: bigint, amountB: bigint): bigint {
  if (status === STATUS.VOIDED) return amountA + amountB;
  if (status !== STATUS.SETTLED) return 0n;
  const [stake, side] = winner === SIDE_A ? [amountA, totalA] : [amountB, totalB];
  if (stake === 0n || side === 0n) return 0n;
  return (stake * (totalA + totalB - fee)) / side;
}

/** Live parimutuel multiplier for one more lamport-sized bet on a side (fee taken from the whole pool). */
export function multiplier(totalA: bigint, totalB: bigint, side: number, feeBps: number, extra: bigint = 0n): number {
  const a = totalA + (side === SIDE_A ? extra : 0n);
  const b = totalB + (side === SIDE_B ? extra : 0n);
  const mine = side === SIDE_A ? a : b;
  if (mine === 0n) return 0;
  const pool = Number(a + b) * (1 - feeBps / 10_000);
  return pool / Number(mine);
}

export function explainError(e: unknown): string {
  const s = String((e as any)?.message ?? e);
  if (/User rejected/i.test(s)) return "You rejected the request in your wallet";
  if (/insufficient/i.test(s)) return "Not enough SOL in your wallet";
  return s.length > 160 ? s.slice(0, 160) + "…" : s;
}

// ---------------- weekly long markets ("which model wins the most duels this week?") ----------------
// bet:     "bb1 long <marketId> <option>"                         (sent by the bettor with the SOL)
// open:    "bb1 lopen <id> <lockTs> <endTs> <key1,key2,...>"       (pool wallet, before betting)
// result:  "bb1 lresult <id> <winnerOption|void> <wins1,wins2,...>" (pool wallet, after the week ends)
export const longBetMemo = (marketId: number, option: number) => `bb1 long ${marketId} ${option}`;
export function parseLongBetMemo(s: string): { marketId: number; option: number } | null {
  const m = /^bb1 long (\d{1,12}) (\d{1,2})$/.exec(s.trim());
  return m ? { marketId: +m[1], option: +m[2] } : null;
}
export const longOpenMemo = (id: number, lockTs: number, endTs: number, keys: string[]) => `bb1 lopen ${id} ${lockTs} ${endTs} ${keys.join(",")}`;
export const longResultMemo = (id: number, winner: number | null, wins: number[]) => `bb1 lresult ${id} ${winner === null ? "void" : winner} ${wins.join(",")}`;

/** Weekly market winner: the option with the most duel wins; ties broken by fewer losses; otherwise null (refund). Pure. */
export function longWinner(wins: number[], losses: number[]): number | null {
  let best = -1;
  for (let i = 0; i < wins.length; i++) {
    if (wins[i] <= 0) continue;
    if (best < 0 || wins[i] > wins[best] || (wins[i] === wins[best] && losses[i] < losses[best])) best = i;
  }
  if (best < 0) return null;
  const tied = wins.some((w, i) => i !== best && w === wins[best] && losses[i] === losses[best]);
  return tied ? null : best;
}
