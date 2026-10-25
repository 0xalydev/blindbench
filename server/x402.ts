// Pays every model call with x402 (HTTP 402) from one Solana wallet (X402_PAYER_KEYPAIR) in USDC.
// The gateway (default x402gate.io, OpenRouter model ids) answers 402 with the price; the client signs a
// USDC payment on Solana and retries. No API key, no prepaid account.
import { AsyncLocalStorage } from "node:async_hooks";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { ExactSvmSchemeV1 } from "@x402/svm/v1";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { env, payerKeypair } from "./env.ts";
import { db, now } from "./db.ts";

type PaidFetch = typeof fetch;

/**
 * x402gate answers 402 with the v2 requirements in the JSON body ({ error, accepts }) and no PAYMENT-REQUIRED
 * header, while @x402/fetch only reads that header (or a v1 body). Copy the body into the header it expects;
 * the payment then goes back in the PAYMENT-SIGNATURE header, which is what the gateway reads.
 */
export const gatewayFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (res.status !== 402 || res.headers.get("PAYMENT-REQUIRED")) return res;
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const headers = new Headers(res.headers);
  if (body && Array.isArray(body.accepts) && body.x402Version !== 1) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const required = { x402Version: body.x402Version ?? 2, error: body.error, resource: body.resource ?? { url, description: "", mimeType: "application/json" }, accepts: body.accepts };
    headers.set("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(required)).toString("base64"));
  }
  return new Response(text, { status: res.status, statusText: res.statusText, headers });
};
let paid: Promise<PaidFetch> | null = null;
const spendCtx = new AsyncLocalStorage<{ usd: number }>();

async function build(): Promise<PaidFetch> {
  const kp = payerKeypair();
  const signer = await createKeyPairSignerFromBytes(kp.secretKey);
  const cfg = { rpcUrl: env.x402RpcUrl };
  const client = x402Client.fromConfig({
    schemes: [
      { network: "solana:*", client: new ExactSvmScheme(signer, cfg) },
      { network: "solana:*", client: new UptoSvmScheme(signer, cfg) },
      { network: "solana" as `${string}:${string}`, client: new ExactSvmSchemeV1(signer), x402Version: 1 },
    ],
    // hard cap per call so a bad quote can never drain the wallet
    spendControls: { maxAmountPerPayment: `$${env.x402MaxUsdPerCall}` },
  });
  client.onAfterPaymentCreation(async (ctx) => {
    const store = spendCtx.getStore();
    const atomic = Number(ctx.selectedRequirements.amount ?? 0);
    if (store && Number.isFinite(atomic)) store.usd += atomic / 1e6; // USDC has 6 decimals
  });
  return wrapFetchWithPayment(gatewayFetch, client) as PaidFetch;
}

export function x402Ready(): boolean {
  return !!env.x402PayerKeypair;
}

/** fetch() that pays x402 challenges. Returns the response and the USDC spent on it. */
export async function paidFetch(url: string, init: RequestInit): Promise<{ res: Response; usd: number }> {
  paid ??= build();
  const f = await paid;
  const store = { usd: 0 };
  const res = await spendCtx.run(store, () => f(url, init));
  return { res, usd: store.usd };
}

export function recordSpend(model: string, marketId: number | null, usd: number, kind: "duel" | "probe") {
  if (usd > 0) db.prepare("INSERT INTO spend (ts, model, market_id, usd, kind) VALUES (?, ?, ?, ?, ?)").run(now(), model, marketId, usd, kind);
}

export function spendSummary() {
  const day = now() - 86400;
  const r = db.prepare("SELECT COALESCE(SUM(usd),0) AS d, COUNT(*) AS n FROM spend WHERE ts >= ?").get(day) as { d: number; n: number };
  const all = db.prepare("SELECT COALESCE(SUM(usd),0) AS t FROM spend").get() as { t: number };
  return { last24hUsd: r.d, last24hCalls: r.n, totalUsd: all.t };
}
