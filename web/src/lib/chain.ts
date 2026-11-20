import { Connection, PublicKey, Transaction, ComputeBudgetProgram, type TransactionInstruction } from "@solana/web3.js";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { betInstructions, explainError } from "@shared/protocol.ts";

// All RPC goes through our server (/rpc) so no RPC key is ever exposed in the browser.
export const connection = new Connection(`${window.location.origin}/rpc`, { commitment: "confirmed", disableRetryOnRateLimit: true });

async function confirm(sig: string, lastValidBlockHeight: number) {
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = (await connection.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    if (i % 5 === 4 && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) throw new Error("Transaction expired, please try again");
  }
  throw new Error("Not confirmed yet, check your wallet history");
}

async function send(wallet: WalletContextState, ixs: TransactionInstruction[]) {
  if (!wallet.publicKey) throw new Error("Connect a wallet first");
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: wallet.publicKey, blockhash, lastValidBlockHeight });
  tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }), ...ixs);
  try {
    const sig = await wallet.sendTransaction(tx, connection, { skipPreflight: false, maxRetries: 3 });
    await confirm(sig, lastValidBlockHeight);
    return sig;
  } catch (e) {
    throw new Error(explainError(e));
  }
}

export interface BetReceipt { sig: string; status: string; reason?: string | null }

/** A bet is a SOL transfer to the pool wallet with a memo naming the duel and side. After it confirms the
 *  server is told the signature and books it (or refunds it, with the reason, if it cannot count). */
export async function placeBet(wallet: WalletContextState, pool: string, marketId: number, side: number, lamports: bigint): Promise<BetReceipt> {
  const sig = await send(wallet, betInstructions(wallet.publicKey!, new PublicKey(pool), marketId, side, lamports));
  for (let i = 0; i < 6; i++) {
    const r = await fetch("/api/bets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signature: sig }) }).then((x) => x.json()).catch(() => null);
    if (r && r.status && r.status !== "pending") return { sig, status: r.status, reason: r.reason };
    await new Promise((res) => setTimeout(res, 1500));
  }
  return { sig, status: "pending" };
}

export const explorer = (cluster: string, kind: "tx" | "address", v: string) =>
  `https://solscan.io/${kind === "tx" ? "tx" : "account"}/${v}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;
