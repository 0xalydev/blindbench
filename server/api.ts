import express from "express";
import cors from "cors";
import { poolTokenAccount, tokenInfoSync } from "./token.ts";
import { getLong, listLong, publicLong } from "./long.ts";
import fs from "node:fs";
import path from "node:path";
import { env, lanesConfig, models, pool, ROOT } from "./env.ts";
import { healthOf } from "./models.ts";
import { db, getMarket } from "./db.ts";
import { bus } from "./bus.ts";
import { ingest, syncBets } from "./bets.ts";
import { feeBps, minBet, paused } from "./settings.ts";
import { poolHealth } from "./transfers.ts";
import * as S from "./stats.ts";
import { comments, commentCount, holders, postComment, series } from "./social.ts";
import { registerReferral, rewardsConfig, rewardsView } from "./rewards.ts";
import { isPubkey } from "./sig.ts";

const RPC_METHODS = new Set([
  "getLatestBlockhash", "sendTransaction", "getSignatureStatuses", "getBalance", "getAccountInfo", "getMultipleAccounts",
  "simulateTransaction", "getMinimumBalanceForRentExemption", "getFeeForMessage", "getBlockHeight", "getSlot",
  "getEpochInfo", "getRecentPrioritizationFees", "isBlockhashValid", "getGenesisHash", "getVersion", "getTransaction",
  "getTokenAccountBalance",
]);
const hits = new Map<string, { n: number; t: number }>();
function limited(ip: string, max: number): boolean {
  const t = Date.now();
  const h = hits.get(ip);
  if (!h || t - h.t > 60_000) { hits.set(ip, { n: 1, t }); return false; }
  h.n++;
  return h.n > max;
}

/** What the site needs to build a token bet (null until the token is loaded at boot). */
function tokenView() {
  const t = tokenInfoSync();
  if (!t) return null;
  let poolAccount = "";
  try { poolAccount = poolTokenAccount(t).toBase58(); } catch { /* pool wallet not loaded */ }
  return { mint: t.mint.toBase58(), program: t.program.toBase58(), decimals: t.decimals, poolAccount, minBet: env.tokenMinBet, prizeSol: env.holderPrizeSol, symbol: "BLINDBENCH" };
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.use(cors());
  app.use(express.json({ limit: "256kb" }));

  // ---- JSON-RPC proxy: the browser never sees the Alchemy key ----
  app.post("/rpc", async (req, res) => {
    if (limited(`rpc:${req.ip}`, 240)) return res.status(429).json({ error: "slow down" });
    const body = req.body;
    const calls = Array.isArray(body) ? body : [body];
    if (!calls.length || calls.length > 20 || calls.some((c) => !c || !RPC_METHODS.has(c.method))) return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "method not allowed" } });
    try {
      const r = await fetch(env.rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      res.status(r.status).type("application/json").send(await r.text());
      if (calls.some((c) => c.method === "sendTransaction")) setTimeout(() => void syncBets().catch(() => {}), 2500);
    } catch (e) {
      res.status(502).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "rpc unavailable" } });
    }
  });

  const api = express.Router();
  api.get("/config", (_req, res) => {
    let poolAddr = "";
    try { poolAddr = pool().publicKey.toBase58(); } catch { /* not configured */ }
    res.json({
      cluster: env.cluster, pool: poolAddr, feeBps: feeBps(), minBet: minBet(), paused: paused(), treasury: env.treasury,
      tokenCa: env.tokenCa,
      token: tokenView(),
      models: models().map(({ key, name, org }) => ({ key, name, org })),
    });
  });
  api.get("/lanes/:key", (req, res) => res.json(S.laneView(String(req.params.key))));
  api.get("/lanes", (_req, res) => res.json(S.laneView("")));
  api.get("/stats", (_req, res) => res.json(S.siteStats()));
  api.get("/markets", (req, res) => res.json(S.listMarkets(String(req.query.filter ?? "all"))));
  api.get("/markets/:id", (req, res) => {
    const m = getMarket(Number(req.params.id));
    if (!m || !m.onchain) return res.status(404).json({ error: "duel not found" });
    res.json({ market: S.publicMarket(m), history: S.poolHistory(m.id), activity: S.activity(m.id, 50), scorecard: S.scorecard(m), tape: { a: S.modelRecord(m.model_a), b: S.modelRecord(m.model_b) }, createSig: m.create_sig, settleSig: m.settle_sig,
      holders: holders(m.id), series: series(m), commentCount: commentCount(m.id) });
  });
  api.get("/markets/:id/comments", (req, res) => res.json(comments(Number(req.params.id))));
  api.post("/markets/:id/comments", (req, res) => {
    if (limited(`comment:${req.ip}`, 20)) return res.status(429).json({ error: "slow down" });
    const m = getMarket(Number(req.params.id));
    if (!m || !m.onchain) return res.status(404).json({ error: "duel not found" });
    const r = postComment(m.id, req.body ?? {});
    if ("error" in r) return res.status(r.status ?? 400).json(r);
    res.json(r);
  });
  // ---- referral program (paid out of the fee) ----
  api.get("/rewards/config", (_req, res) => res.json(rewardsConfig()));
  api.get("/rewards/:wallet", (req, res) => {
    const w = String(req.params.wallet);
    if (!isPubkey(w)) return res.status(400).json({ error: "bad wallet address" });
    res.json(rewardsView(w));
  });
  api.post("/referrals", (req, res) => {
    if (limited(`ref:${req.ip}`, 10)) return res.status(429).json({ error: "slow down" });
    const r = registerReferral(req.body ?? {});
    if ("error" in r) return res.status(400).json(r);
    res.json(r);
  });
  api.get("/markets/:id/tasks", (req, res) => {
    const m = getMarket(Number(req.params.id));
    if (!m) return res.status(404).json({ error: "duel not found" });
    const t = S.taskBreakdown(m);
    if (!t) return res.status(403).json({ error: "tasks stay sealed until betting locks" });
    res.json({ seed: m.seed, salt: m.salt, commitment: m.commitment, tasks: t });
  });
  api.get("/models", (_req, res) => {
    const t = Date.now() / 1000;
    const lanes = lanesConfig().lanes;
    res.json(models().map((m) => {
      const h = healthOf(m.key);
      const status = !h || !h.checked_ts ? "unchecked" : h.disabled_until > t ? "paused" : h.verified ? "working" : "not answering";
      const rec = S.modelRecord(m.key);
      return { key: m.key, name: m.name, org: m.org, id: m.openrouter, inPrice: m.inPrice ?? null, outPrice: m.outPrice ?? null, context: m.context ?? null, status,
        latencyMs: h?.latency_ms ?? null, checkedTs: h?.checked_ts ?? null, duels: rec.duels, winRate: rec.winRate,
        lanes: lanes.filter((l) => l.pairs === "auto" ? (l.maxOutputPrice === undefined || (m.outPrice ?? 0) <= l.maxOutputPrice) : l.pairs.some((p) => p.includes(m.key))).map((l) => l.key) };
    }));
  });
  api.get("/models/:key/profile", (req, res) => {
    const p = S.modelProfile(String(req.params.key));
    if (!p) return res.status(404).json({ error: "model not found" });
    res.json(p);
  });
  api.get("/burns", (_req, res) => res.json(S.burns(50)));
  api.get("/treasury", async (_req, res) => {
    try { const { treasuryView } = await import("./claims.ts"); res.json(await treasuryView()); }
    catch (e) { res.status(500).json({ error: String((e as Error).message ?? e) }); }
  });
  api.get("/weekly", (req, res) => res.json(listLong(req.query.user ? String(req.query.user) : undefined)));
  api.get("/weekly/:id", (req, res) => {
    const m = getLong(Number(req.params.id));
    if (!m || !m.onchain) return res.status(404).json({ error: "weekly market not found" });
    res.json(publicLong(m, req.query.user ? String(req.query.user) : undefined));
  });
  api.get("/records", (req, res) => res.json(S.allRecords(req.query.days ? Number(req.query.days) : null).filter((r) => req.query.all ? true : r.duels > 0)));
  api.get("/leaderboard", (req, res) => res.json(S.leaderboard(req.query.days ? Number(req.query.days) : null)));
  api.get("/portfolio/:wallet", (req, res) => res.json(S.portfolio(String(req.params.wallet))));
  api.get("/activity", (_req, res) => res.json(S.activity(undefined, 40)));
  api.post("/notify", (req, res) => {
    if (limited(`notify:${req.ip}`, 30)) return res.status(429).end();
    void syncBets().catch(() => {});
    res.json({ ok: true });
  });
  // the website reports each bet signature right after confirming it (the scanner would find it a few seconds later anyway)
  api.post("/bets", async (req, res) => {
    if (limited(`bets:${req.ip}`, 60)) return res.status(429).json({ error: "slow down" });
    const sig = String(req.body?.signature ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return res.status(400).json({ error: "bad signature" });
    try {
      const status = await ingest(sig);
      const row = db.prepare("SELECT status, reason, market_id AS marketId, amount FROM bets WHERE sig = ?").get(sig) ?? { status };
      res.json(row);
    } catch (e) { res.status(502).json({ error: (e as Error).message }); }
  });
  api.get("/stream", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    res.write(`retry: 3000\n\n`);
    const on = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    bus.on("update", on);
    const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
    req.on("close", () => { bus.off("update", on); clearInterval(ping); });
  });
  api.get("/health", async (_req, res) => {
    const n = db.prepare("SELECT COUNT(*) AS n FROM markets").get() as { n: number };
    res.json({ ok: true, markets: n.n, pool: await poolHealth().catch(() => null) });
  });
  app.use("/api", api);

  // ---- website (built by `npm run build`) ----
  const dist = path.join(ROOT, "web/dist");
  if (fs.existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: "1h" }));
    app.get(/^\/(?!api|rpc).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
  }
  return app;
}
