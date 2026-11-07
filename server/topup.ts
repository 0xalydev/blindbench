// Keeps the x402 payer wallet funded. Every minute: if its USDC balance is below TOPUP_MIN_USD ($50),
// the dev claim wallet (TOPUP_SOURCE_KEYPAIR, where the 3% fees arrive) sends USDC to bring it back to
// TOPUP_TARGET_USD. If the claim wallet has too little USDC, it first swaps SOL -> USDC on Jupiter,
// always keeping TOPUP_KEEP_SOL for fees. Never more than TOPUP_MAX_USD_PER_DAY per 24 hours.
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { env, payerKeypair, topupSource } from "./env.ts";
import { db, now } from "./db.ts";
import { log } from "./bus.ts";

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUP = "https://api.jup.ag/swap/v1";

let conn: Connection | null = null;
const mainnet = () => (conn ??= new Connection(env.x402RpcUrl, { commitment: "confirmed" }));

export async function usdcBalance(owner: PublicKey): Promise<number> {
  try {
    const r = await mainnet().getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, owner));
    return Number(r.value.uiAmount ?? 0);
  } catch { return 0; } // no token account yet
}

async function confirm(sig: string, lastValidBlockHeight: number) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = (await mainnet().getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`tx failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    if (i % 5 === 4 && (await mainnet().getBlockHeight("confirmed")) > lastValidBlockHeight) throw new Error("tx expired");
  }
  throw new Error("tx not confirmed");
}

const jupHeaders = () => (env.jupiterApiKey ? { "x-api-key": env.jupiterApiKey } : {}) as Record<string, string>;

async function jupQuote(lamports: number) {
  const url = `${JUP}/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${lamports}&slippageBps=50`;
  const r = await fetch(url, { headers: jupHeaders() });
  if (!r.ok) throw new Error(`Jupiter quote HTTP ${r.status}`);
  return (await r.json()) as any;
}

/** USD price of 1 SOL from a Jupiter quote. */
export async function solPriceUsd(): Promise<number> {
  const q = await jupQuote(LAMPORTS_PER_SOL);
  return Number(q.outAmount) / 1e6;
}

async function swapSolToUsdc(source: Keypair, lamports: number): Promise<{ sig: string; usdc: number }> {
  const quote = await jupQuote(lamports);
  const r = await fetch(`${JUP}/swap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...jupHeaders() },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: source.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
  });
  if (!r.ok) throw new Error(`Jupiter swap HTTP ${r.status}`);
  const { swapTransaction, lastValidBlockHeight, simulationError } = (await r.json()) as any;
  if (simulationError) throw new Error(`Jupiter swap would fail: ${simulationError.error ?? simulationError.errorCode}`);
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
  tx.sign([source]);
  const sig = await mainnet().sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await confirm(sig, Number(lastValidBlockHeight ?? (await mainnet().getBlockHeight()) + 150));
  return { sig, usdc: Number(quote.outAmount) / 1e6 };
}

async function sendUsdc(source: Keypair, to: PublicKey, usd: number): Promise<string> {
  const amount = BigInt(Math.floor(usd * 1e6));
  const from = getAssociatedTokenAddressSync(USDC_MINT, source.publicKey);
  const dest = getAssociatedTokenAddressSync(USDC_MINT, to);
  const { blockhash, lastValidBlockHeight } = await mainnet().getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: source.publicKey, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    createAssociatedTokenAccountIdempotentInstruction(source.publicKey, dest, to, USDC_MINT),
    createTransferCheckedInstruction(from, USDC_MINT, dest, source.publicKey, amount, 6),
  );
  tx.sign(source);
  const sig = await mainnet().sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await confirm(sig, lastValidBlockHeight);
  return sig;
}

let busy = false;
let lastAttempt = 0;
export async function topupTick(): Promise<string | null> {
  if (busy || !env.x402PayerKeypair || !env.topupSourceKeypair) return null;
  if (Date.now() - lastAttempt < 10 * 60_000) return null; // at most one attempt every 10 minutes
  busy = true;
  try {
    const payer = payerKeypair().publicKey;
    const bal = await usdcBalance(payer);
    if (bal >= env.topupMinUsd) return null;
    lastAttempt = Date.now();
    const spent24h = (db.prepare("SELECT COALESCE(SUM(usd),0) AS s FROM topups WHERE ts >= ?").get(now() - 86400) as { s: number }).s;
    const need = Math.min(env.topupTargetUsd - bal, env.topupMaxUsdPerDay - spent24h);
    if (need < 1) { log("topup", `payer at $${bal.toFixed(2)} but the daily top-up limit ($${env.topupMaxUsdPerDay}) is used up`); return null; }
    const source = topupSource();
    let have = await usdcBalance(source.publicKey);
    let swapSig: string | null = null, solUsed = 0;
    if (have < need) {
      const price = await solPriceUsd();
      const solBal = (await mainnet().getBalance(source.publicKey)) / LAMPORTS_PER_SOL;
      const spare = solBal - env.topupKeepSol - 0.01;
      const wantSol = ((need - have) / price) * 1.02;
      solUsed = Math.min(wantSol, spare);
      if (solUsed > 0.001) {
        const s = await swapSolToUsdc(source, Math.floor(solUsed * LAMPORTS_PER_SOL));
        swapSig = s.sig;
        have = await usdcBalance(source.publicKey);
        log("topup", `swapped ${solUsed.toFixed(4)} SOL -> ~$${s.usdc.toFixed(2)} USDC in the dev claim wallet (${s.sig})`);
      }
    }
    const send = Math.min(need, have);
    if (send < 1) {
      log("topup", `payer at $${bal.toFixed(2)} and the dev claim wallet ${source.publicKey.toBase58()} has no spare USDC/SOL to send`);
      db.prepare("INSERT INTO topups (ts, usd, sol, swap_sig, transfer_sig, note) VALUES (?, 0, ?, ?, NULL, 'source empty')").run(now(), solUsed, swapSig);
      return null;
    }
    const sig = await sendUsdc(source, payer, send);
    db.prepare("INSERT INTO topups (ts, usd, sol, swap_sig, transfer_sig, note) VALUES (?, ?, ?, ?, ?, 'ok')").run(now(), send, solUsed, swapSig, sig);
    log("topup", `sent $${send.toFixed(2)} USDC from the dev claim wallet to the x402 payer wallet ${payer.toBase58()} (${sig})`);
    return sig;
  } catch (e) {
    log("topup", `failed: ${(e as Error).message}`);
    return null;
  } finally {
    busy = false;
  }
}

export function startTopup() {
  setTimeout(() => void topupTick(), 15_000);
  setInterval(() => void topupTick(), 60_000);
}
