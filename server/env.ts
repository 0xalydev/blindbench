import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const str = (k: string, d = "") => (process.env[k] ?? d).trim();
const num = (k: string, d: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && process.env[k] !== "" && process.env[k] !== undefined ? v : d; };
const bool = (k: string, d: boolean) => { const v = process.env[k]; return v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(v); };

export const env = {
  cluster: str("SOLANA_CLUSTER", "devnet"),
  rpcUrl: str("RPC_URL", "https://api.devnet.solana.com"),
  // pool wallet: receives every bet, pays winners and refunds, signs the seal + result memos
  poolKeypair: str("POOL_KEYPAIR", "./keys/pool.json"),
  // SOL the pool wallet keeps on top of what it owes bettors, for network fees (you deposit this once)
  poolReserveSol: num("POOL_RESERVE_SOL", 0.05),
  treasury: str("TREASURY_WALLET"),
  // wallets whose transfers to the pool wallet without a bet memo are deposits (reserve top-ups), not bets
  poolFunders: str("POOL_FUNDERS").split(",").map((x) => x.trim()).filter(Boolean),
  feeBps: num("FEE_BPS", 300),
  minBetSol: num("MIN_BET_SOL", 0.01),
  // transfers below this that cannot be matched to a bet are kept (not refunded) so dust spam cannot drain fees
  refundMinSol: num("REFUND_MIN_SOL", 0.001),
  // a locked duel still not settled this many minutes after its window ends is refunded automatically
  voidAfterMin: num("VOID_AFTER_MIN", 30),
  priorityMicroLamports: num("PRIORITY_MICRO_LAMPORTS", 20000),
  // ---- models, paid per request with x402 ----
  x402Gateway: str("X402_GATEWAY_URL", "https://x402gate.io"),
  x402ChatPath: str("X402_CHAT_PATH", "/v1/openrouter/chat/completions"),
  x402PayerKeypair: str("X402_PAYER_KEYPAIR"),
  x402RpcUrl: str("X402_RPC_URL", "https://api.mainnet-beta.solana.com"),
  x402MaxUsdPerCall: num("X402_MAX_USD_PER_CALL", 0.5),
  openrouterApiKey: str("OPENROUTER_API_KEY"),
  openrouterCheapModels: str("OPENROUTER_CHEAP_MODELS").split(",").map((x) => x.trim()).filter(Boolean),
  modelsCatalogUrl: str("MODELS_CATALOG_URL", "https://openrouter.ai/api/v1/models"),
  modelsMaxOutputPrice: num("MODELS_MAX_OUTPUT_PRICE", 60),
  modelsMaxAgeDays: num("MODELS_MAX_AGE_DAYS", 730),
  modelsAutoSync: bool("MODELS_AUTO_SYNC", true),
  // ---- payer wallet auto top-up from the dev claim wallet ----
  topupSourceKeypair: str("TOPUP_SOURCE_KEYPAIR"),
  topupMinUsd: num("TOPUP_MIN_USD", 50),
  topupTargetUsd: num("TOPUP_TARGET_USD", 100),
  topupMaxUsdPerDay: num("TOPUP_MAX_USD_PER_DAY", 500),
  topupKeepSol: num("TOPUP_KEEP_SOL", 0.05),
  jupiterApiKey: str("JUPITER_API_KEY"),
  // ---- creator-fee split (claims.ts): every 5 minutes the claimed fees are split 50 / 30 / 20 ----
  // CLAIM_KEYPAIR = the wallet the pump.fun creator fees are claimed into (key file path or base58 secret)
  claimKeypair: str("CLAIM_KEYPAIR"),
  // 30% goes here for LLM costs (empty = the x402 payer wallet)
  llmWallet: str("LLM_WALLET"),
  // 20% goes to this wallet, which buys $BLINDBENCH on Jupiter and burns it
  buybackKeypair: str("BUYBACK_KEYPAIR"),
  claimMinSol: num("CLAIM_MIN_SOL", 0.01),
  claimKeepSol: num("CLAIM_KEEP_SOL", 0.005),
  buybackKeepSol: num("BUYBACK_KEEP_SOL", 0.01),
  claimBuybackSlippageBps: num("CLAIM_BUYBACK_SLIPPAGE_BPS", 300),
  voidIfApiFailuresPct: num("VOID_IF_API_FAILURES_PCT", 15),
  port: num("PORT", 8080),
  dbPath: path.resolve(ROOT, str("DB_PATH", "./data/blindbench.db")),
  lanes: bool("LANES", true),
  autoClaim: bool("AUTO_CLAIM", true),
  indexMarketsMs: num("INDEX_MARKETS_MS", 3000),
  indexPositionsMs: num("INDEX_POSITIONS_MS", 8000),
  tokenCa: str("TOKEN_CA"),
  // ---- holder duels (bets in the project token) ----
  // smallest token bet, in whole tokens
  tokenMinBet: num("TOKEN_MIN_BET", 10000),
  // token transfers below this (whole tokens) that cannot count as a bet are kept, not sent back
  tokenRefundMin: num("TOKEN_REFUND_MIN", 1000),
  // SOL prize per token duel, shared by the winners, paid from the dev claim wallet (0 = no prize)
  holderPrizeSol: num("HOLDER_PRIZE_SOL", 0),
  production: process.env.NODE_ENV === "production",
};


export function loadKeypair(ref: string, label: string): Keypair {
  if (!ref) throw new Error(`${label} is not set in .env`);
  const p = path.resolve(ROOT, ref);
  if (fs.existsSync(p)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
  try { return Keypair.fromSecretKey(bs58.decode(ref)); } catch { throw new Error(`${label}: file not found and not a base58 secret key (${ref})`); }
}

let _pool: Keypair | null = null;
export const pool = () => (_pool ??= loadKeypair(env.poolKeypair, "POOL_KEYPAIR"));
export const payerKeypair = () => loadKeypair(env.x402PayerKeypair, "X402_PAYER_KEYPAIR");
export const topupSource = () => loadKeypair(env.topupSourceKeypair, "TOPUP_SOURCE_KEYPAIR");
export const claimWallet = () => loadKeypair(env.claimKeypair, "CLAIM_KEYPAIR");
export const buybackWallet = () => loadKeypair(env.buybackKeypair, "BUYBACK_KEYPAIR");

export interface ModelInfo {
  key: string; name: string; org: string; openrouter: string; inPrice?: number; outPrice?: number; context?: number; created?: number;
  /** largest reply a live provider allows (null = no stated limit) */
  maxOut?: number | null;
  /** thinks before answering: thinking tokens count toward max_tokens, so we ask for low/medium effort */
  reasoning?: boolean;
  /** gateway price in USD for one call, by max_tokens ("4000": 0.0035), read from its free 402 quote */
  quote?: Record<string, number>;
}
export interface Lane {
  key: string; label: string; minutes: number; tasks: number; maxTokens: number;
  /** "auto" = every verified working model within the price limits, paired fresh each window; or a fixed list of [a, b] keys */
  pairs: "auto" | [string, string][];
  maxOutputPrice?: number; // $ per 1M output tokens, for "auto"
  maxProbeLatencyMs?: number; // skip models slower than this on the health check, for "auto"
  /** "token" = holder duels: bets in the project token, winners get a SOL prize, losing tokens are burned */
  currency?: "sol" | "token";
}
let modelsCache: { mtime: number; list: ModelInfo[] } | null = null;
/** config/models.json, re-read automatically when the file changes (models:sync rewrites it). */
export const models = (): ModelInfo[] => {
  const p = path.join(ROOT, "config/models.json");
  const mtime = fs.statSync(p).mtimeMs;
  if (!modelsCache || modelsCache.mtime !== mtime) modelsCache = { mtime, list: JSON.parse(fs.readFileSync(p, "utf8")) };
  return modelsCache.list;
};
export const lanesConfig = (): { createAheadSec: number; lanes: Lane[] } => JSON.parse(fs.readFileSync(path.join(ROOT, "config/lanes.json"), "utf8"));
export const laneByMinutes = (min: number) => lanesConfig().lanes.find((l) => l.minutes === min);
export const modelByKey = (k: string) => models().find((m) => m.key === k);
