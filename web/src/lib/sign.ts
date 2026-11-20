import bs58 from "bs58";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { commentMessage, referralMessage } from "@shared/messages.ts";

async function signText(wallet: WalletContextState, text: string): Promise<string> {
  if (!wallet.publicKey) throw new Error("Connect a wallet first");
  if (!wallet.signMessage) throw new Error("This wallet cannot sign messages. Try Phantom or Solflare.");
  return bs58.encode(await wallet.signMessage(new TextEncoder().encode(text)));
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j as T;
}

/** Signing costs nothing: it is a message, not a transaction. */
export async function postComment(wallet: WalletContextState, marketId: number, body: string) {
  const ts = Math.floor(Date.now() / 1000);
  const text = body.replace(/\r\n/g, "\n").trim();
  const signature = await signText(wallet, commentMessage(marketId, ts, text));
  return post<{ ok: true; id: number }>(`/markets/${marketId}/comments`, { user: wallet.publicKey!.toBase58(), body: text, ts, signature });
}

export async function joinReferral(wallet: WalletContextState, referrer: string) {
  const ts = Math.floor(Date.now() / 1000);
  const user = wallet.publicKey!.toBase58();
  const signature = await signText(wallet, referralMessage(user, referrer, ts));
  return post<{ ok: true }>("/referrals", { user, referrer, ts, signature });
}

// ---- ?ref=<wallet> from a shared link, kept until the visitor connects a wallet ----
const REF_KEY = "bb_ref";
const isAddr = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
export function captureRef() {
  try {
    const r = new URLSearchParams(window.location.search).get("ref");
    if (r && isAddr(r)) localStorage.setItem(REF_KEY, r);
  } catch { /* storage unavailable */ }
}
export const savedRef = () => { try { return localStorage.getItem(REF_KEY); } catch { return null; } };
export const clearRef = () => { try { localStorage.removeItem(REF_KEY); } catch { /* ignore */ } };
