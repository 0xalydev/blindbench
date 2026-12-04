import { env, pool } from "./env.ts";
import { createApp } from "./api.ts";
import { startBetScanner } from "./bets.ts";
import { startLanes } from "./lanes.ts";
import { startRunner } from "./runner.ts";
import { startPayouts } from "./payouts.ts";
import { log } from "./bus.ts";
import { startModelUpkeep } from "./models.ts";
import { startTopup, usdcBalance } from "./topup.ts";
import { startRewards } from "./rewards.ts";
import { poolHealth } from "./transfers.ts";
import { payerKeypair, topupSource } from "./env.ts";

const sol = (l: number) => (l / 1e9).toFixed(4);

async function main() {
  const app = createApp();
  app.listen(env.port, () => log("boot", `Blindbench on http://localhost:${env.port} (${env.cluster})`));
  try { pool(); } catch (e) { log("boot", `pool wallet not loaded (${(e as Error).message}): website only, no betting. Run \`npm run admin -- keygen\``); return; }
  if (!env.treasury) log("boot", "WARNING: TREASURY_WALLET is empty, fees stay in the pool wallet");
  try {
    const h = await poolHealth();
    log("boot", `pool wallet ${h.pool} holds ${sol(h.balance)} SOL, owes ${sol(h.owed)} SOL, spare ${sol(h.spare)} SOL`);
    if (h.spare < h.reserveTarget) log("boot", `WARNING: keep at least ${sol(h.reserveTarget)} SOL spare in the pool wallet for network fees (send it from the treasury wallet or a POOL_FUNDERS wallet)`);
  } catch (e) { log("boot", `pool wallet balance check failed: ${(e as Error).message}`); }
  if (env.tokenCa) {
    try {
      const { ensurePoolTokenAccount, tokenInfo } = await import("./token.ts");
      const t = await tokenInfo();
      const acct = await ensurePoolTokenAccount();
      log("boot", `holder duels on: token ${env.tokenCa} (${t?.decimals} decimals), pool token account ${acct}, prize ${env.holderPrizeSol} SOL per duel, min bet ${env.tokenMinBet} tokens`);
    } catch (e) { log("boot", `holder duels off: ${(e as Error).message}`); }
  }
  startBetScanner();
  if (env.lanes) startLanes();
  startRunner();
  startPayouts();
  { const { startLong } = await import("./long.ts"); startLong(); }
  startRewards();
  { const { startClaims } = await import("./claims.ts"); startClaims(); }
  // models are paid with OpenRouter API key (if set) or with x402 from the payer wallet
  if (env.openrouterApiKey) {
    log("boot", `openrouter direct mode active${env.openrouterCheapModels.length ? ` (background cheap pool: ${env.openrouterCheapModels.join(", ")})` : ""}`);
  } else if (!env.x402PayerKeypair) log("boot", "WARNING: X402_PAYER_KEYPAIR is empty, models cannot be paid and duels will be refunded");
  else {
    try {
      const p = payerKeypair().publicKey;
      log("boot", `x402 payer wallet ${p.toBase58()} holds $${(await usdcBalance(p)).toFixed(2)} USDC (mainnet)`);
    } catch (e) { log("boot", `x402 payer wallet: ${(e as Error).message}`); }
    if (env.topupSourceKeypair) {
      try {
        const src = topupSource().publicKey.toBase58();
        if (env.treasury && src !== env.treasury) log("boot", `note: TOPUP_SOURCE_KEYPAIR (${src}) is not TREASURY_WALLET (${env.treasury})`);
        startTopup();
      } catch (e) { log("boot", `top-up off: ${(e as Error).message}`); }
    } else log("boot", "TOPUP_SOURCE_KEYPAIR not set: automatic top-up of the payer wallet is off");
  }
  if (env.modelsAutoSync) startModelUpkeep();
}

main().catch((e) => { console.error(e); process.exit(1); });
