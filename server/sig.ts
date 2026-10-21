// Wallet-signed messages (Phantom / Solflare signMessage): ed25519 over the raw UTF-8 bytes.
import crypto from "node:crypto";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";

export function isPubkey(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  try { return new PublicKey(s).toBase58() === s; } catch { return false; }
}

export function verifyWalletSig(wallet: string, message: string, signatureB58: string): boolean {
  try {
    const sig = Buffer.from(bs58.decode(signatureB58));
    if (sig.length !== 64) return false;
    const x = Buffer.from(new PublicKey(wallet).toBytes()).toString("base64url");
    const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    return crypto.verify(null, Buffer.from(message, "utf8"), key, sig);
  } catch { return false; }
}

export { commentMessage, referralMessage } from "../shared/messages.ts";
