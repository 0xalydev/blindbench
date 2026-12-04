import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { env, pool } from "./env.ts";
import { MEMO_PROGRAM_ID, memoIx } from "../shared/protocol.ts";

export const connection = new Connection(env.rpcUrl, { commitment: "confirmed" });

/** Memos are charged per byte and per signer; transfers are cheap. A tight limit keeps the priority fee low. */
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_PROGRAMS = [new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")];
export const computeUnits = (ixs: TransactionInstruction[]) =>
  5_000 + ixs.reduce((u, ix) => u + (ix.programId.equals(MEMO_PROGRAM_ID) ? 80_000
    : ix.programId.equals(ATA_PROGRAM) ? 60_000 // creating a token account (Token-2022 needs more)
    : TOKEN_PROGRAMS.some((p) => ix.programId.equals(p)) ? 20_000 : 2_000), 0);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send and confirm by polling (no websockets needed). Retries on expired blockhash. */
export async function sendTx(ixs: TransactionInstruction[], signers: Keypair[], label = "tx"): Promise<string> {
  const payer = signers[0];
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight });
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits(ixs) }));
      if (env.priorityMicroLamports > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: env.priorityMicroLamports }));
      tx.add(...ixs);
      tx.sign(...signers);
      const raw = tx.serialize();
      const sig = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
      while (true) {
        await sleep(1500);
        const st = (await connection.getSignatureStatuses([sig])).value[0];
        if (st?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(st.err)}`);
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
        const h = await connection.getBlockHeight("confirmed");
        if (h > lastValidBlockHeight) { await connection.sendRawTransaction(raw, { skipPreflight: true }).catch(() => {}); break; }
      }
    } catch (e) {
      lastErr = e;
      const msg = String((e as Error).message ?? e);
      if (/custom program error|failed on-chain|insufficient/i.test(msg)) throw e;
    }
  }
  throw lastErr ?? new Error(`${label}: not confirmed`);
}

/** Write a proof memo to Solana, signed by the pool wallet (no account is created, so no rent). */
export async function sendMemo(text: string, label: string): Promise<string> {
  const p = pool();
  return sendTx([memoIx(text, p.publicKey)], [p], label);
}

export const pk = (s: string) => new PublicKey(s);
