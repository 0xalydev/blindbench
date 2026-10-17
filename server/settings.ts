// Fee, minimum bet and pause: .env defaults, changed at runtime with `npm run admin -- set-fee / set-min-bet / pause`.
import { env } from "./env.ts";
import { kvGet, kvSet } from "./db.ts";

export const MAX_FEE_BPS = 1000;
export const feeBps = () => Number(kvGet("fee_bps") ?? env.feeBps);
export const minBet = () => Number(kvGet("min_bet") ?? Math.round(env.minBetSol * 1e9));
export const paused = () => kvGet("paused") === "1";
export function setFeeBps(bps: number) {
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) throw new Error(`fee must be 0..${MAX_FEE_BPS} bps`);
  kvSet("fee_bps", String(bps));
}
export const setMinBet = (lamports: number) => kvSet("min_bet", String(Math.max(1, Math.round(lamports))));
export const setPaused = (p: boolean) => kvSet("paused", p ? "1" : "0");
