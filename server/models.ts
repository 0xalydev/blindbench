// Every legit, working text model:
//  1. sync   - read the live model catalog (OpenRouter ids, which the x402 gateway serves), keep real text
//              models from known labs, released within MODELS_MAX_AGE_DAYS, under MODELS_MAX_OUTPUT_PRICE,
//              that accept max_tokens and can write a full answer. Then two FREE checks per model:
//              OpenRouter says a provider is up for it (status + uptime), and the x402 gateway serves it
//              (its unpaid 402 reply also gives the exact price per call). Models failing either are left out.
//  2. probe  - send each model a tiny paid request through x402; only models that answer are "verified".
//  3. health - a model whose API fails during a duel is paused (6h, then 24h, then 72h if it keeps failing);
//              right before a duel opens, both models are checked again (free) and a down one is swapped out.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { usdcBalance } from "./topup.ts";
import { env, lanesConfig, models, payerKeypair, ROOT, type Lane, type ModelInfo } from "./env.ts";
import { db, now } from "./db.ts";
import { ask, llmReady } from "./llm.ts";
import { x402Ready } from "./x402.ts";
import { log } from "./bus.ts";
import { Rng } from "../shared/tasks.ts";

const LABS: Record<string, string> = {
  openai: "OpenAI", anthropic: "Anthropic", google: "Google", "x-ai": "xAI", meta: "Meta", "meta-llama": "Meta", mistralai: "Mistral",
  deepseek: "DeepSeek", qwen: "Alibaba", moonshotai: "Moonshot", "z-ai": "Z.ai", minimax: "MiniMax", amazon: "Amazon", microsoft: "Microsoft",
  nvidia: "NVIDIA", cohere: "Cohere", tencent: "Tencent", baidu: "Baidu", "bytedance-seed": "ByteDance", bytedance: "ByteDance",
  thinkingmachines: "Thinking Machines", xiaomi: "Xiaomi", stepfun: "StepFun", inclusionai: "inclusionAI", nousresearch: "Nous Research",
  "ibm-granite": "IBM", upstage: "Upstage", ai21: "AI21", reflection: "Reflection", sakana: "Sakana AI", liquid: "Liquid AI", writer: "Writer",
};
// variants that are not separate realtime chat models
const SKIP = /(:free|:batch|:extended|:thinking|-preview|-exp\b|-contributor|customtools|multi-agent|chat-latest|-legal|-vision-exp)/;

/** On-chain market accounts hold model keys in 32 bytes. */
export function keyFor(id: string): string {
  const k = id.split("/").slice(1).join("/") || id;
  return k.length <= 32 ? k : `${k.slice(0, 25)}-${crypto.createHash("sha256").update(id).digest("hex").slice(0, 6)}`;
}

export function filterCatalog(data: any[], maxOut = env.modelsMaxOutputPrice, maxAgeDays = env.modelsMaxAgeDays, t = now()): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const m of data) {
    const id: string = m.id ?? "";
    const org = id.split("/")[0];
    const a = m.architecture ?? {};
    if (!LABS[org] || SKIP.test(id) || m.expiration_date) continue;
    if (!(a.input_modalities ?? []).includes("text") || JSON.stringify(a.output_modalities ?? []) !== JSON.stringify(["text"])) continue;
    const outPrice = Number(m.pricing?.completion ?? 0) * 1e6, inPrice = Number(m.pricing?.prompt ?? 0) * 1e6;
    if (!(outPrice > 0) || outPrice > maxOut || (m.context_length ?? 0) < 32_000) continue;
    if (m.created && t - m.created > maxAgeDays * 86400) continue;
    // must let us cap the reply, and be able to write a full answer
    const params: string[] | undefined = m.supported_parameters;
    if (params && !params.includes("max_tokens") && !params.includes("max_completion_tokens")) continue;
    const cap = m.top_provider?.max_completion_tokens ?? null;
    if (cap !== null && cap < MIN_REPLY_TOKENS) continue;
    const name = String(m.name ?? id).replace(/^[^:]+:\s*/, "");
    out.push({ key: keyFor(id), name, org: LABS[org], openrouter: id, inPrice: +inPrice.toFixed(4), outPrice: +outPrice.toFixed(4), context: m.context_length, created: m.created,
      maxOut: cap, reasoning: !!params?.includes("reasoning") });
  }
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.key) ? false : (seen.add(m.key), true))).sort((x, y) => x.org.localeCompare(y.org) || (y.created ?? 0) - (x.created ?? 0));
}

/** Smallest lane reply budget: a model that cannot write this many tokens is left out. */
export const MIN_REPLY_TOKENS = 4000;

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if (r.status === 429) { await new Promise((x) => setTimeout(x, 2000 * (i + 1))); continue; }
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch { await new Promise((x) => setTimeout(x, 1000 * (i + 1))); }
  }
  return { status: 0, body: null };
}

/** FREE: is any OpenRouter provider up for this model right now? true / false / null (could not tell). */
export async function providerUp(openrouterId: string): Promise<{ up: boolean | null; maxOut: number | null | undefined }> {
  const base = env.modelsCatalogUrl.replace(/\/models\/?$/, "");
  const r = await getJson(`${base}/models/${openrouterId}/endpoints`);
  if (r.status === 404) return { up: false, maxOut: undefined };
  const eps: any[] | undefined = r.body?.data?.endpoints;
  if (!Array.isArray(eps)) return { up: null, maxOut: undefined };
  const live = eps.filter((e) => e.status === 0 && (e.uptime_last_30m ?? 100) >= 80);
  if (!live.length) return { up: false, maxOut: undefined };
  const caps = live.map((e) => e.max_completion_tokens ?? null);
  return { up: true, maxOut: caps.includes(null) ? null : Math.max(...caps) };
}

/** FREE: ask the x402 gateway for its price without paying. USD per call, 0 = gateway does not serve the model, null = no answer. */
export async function gatewayQuote(openrouterId: string, maxTokens: number): Promise<number | null> {
  const r = await getJson(`${env.x402Gateway.replace(/\/$/, "")}${env.x402ChatPath}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: openrouterId, messages: [{ role: "user", content: "ping" }], max_tokens: maxTokens }),
  });
  if (r.status === 404 || r.status === 400) return 0;
  const sol = (r.body?.accepts as any[] | undefined)?.find((a) => String(a.network).startsWith("solana"));
  if (r.status === 402 && sol) return Number(sol.amount) / 1e6;
  if (r.status === 402) return 0; // served, but not payable on Solana
  return null;
}

/** Run the free checks on a list; drops models a provider or the gateway definitely cannot serve. */
export async function freeChecks(list: ModelInfo[], concurrency = 4): Promise<{ kept: ModelInfo[]; dropped: { key: string; why: string }[] }> {
  const budgets = [...new Set(lanesConfig().lanes.map((l) => l.maxTokens))];
  const kept: ModelInfo[] = [], dropped: { key: string; why: string }[] = [];
  const q = list.slice();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (q.length) {
      const m = q.shift()!;
      const p = await providerUp(m.openrouter);
      if (p.up === false) { dropped.push({ key: m.key, why: "no provider up on OpenRouter" }); continue; }
      if (p.maxOut !== undefined) m.maxOut = p.maxOut;
      if (m.maxOut != null && m.maxOut < MIN_REPLY_TOKENS) { dropped.push({ key: m.key, why: `replies capped at ${m.maxOut} tokens` }); continue; }
      const quote: Record<string, number> = {};
      let served = true;
      for (const b of budgets) {
        const usd = await gatewayQuote(m.openrouter, b);
        if (usd === 0) { served = false; break; }
        if (usd !== null) quote[String(b)] = +usd.toFixed(6);
      }
      if (!served) { dropped.push({ key: m.key, why: "x402 gateway does not serve it on Solana" }); continue; }
      if (Object.keys(quote).length) m.quote = quote;
      kept.push(m);
    }
  }));
  return { kept, dropped };
}

export async function syncCatalog(opts: { checks?: boolean } = {}): Promise<{ total: number; added: string[]; removed: string[]; dropped: { key: string; why: string }[] }> {
  const res = await fetch(env.modelsCatalogUrl);
  if (!res.ok) throw new Error(`catalog HTTP ${res.status}`);
  let list = filterCatalog(((await res.json()) as any).data ?? []);
  let dropped: { key: string; why: string }[] = [];
  if (opts.checks !== false) {
    const r = await freeChecks(list);
    // keep catalog order; if almost everything "failed", the checks themselves are broken: keep the plain list
    if (r.kept.length >= Math.max(5, list.length * 0.3)) { const ok = new Set(r.kept.map((m) => m.key)); list = list.filter((m) => ok.has(m.key)); dropped = r.dropped; }
    else log("models", `free checks kept only ${r.kept.length}/${list.length}, ignoring them this time`);
  }
  if (list.length < 5) throw new Error(`catalog returned only ${list.length} usable models, keeping the current list`);
  const before = new Set(models().map((m) => m.key));
  const after = new Set(list.map((m) => m.key));
  fs.writeFileSync(path.join(ROOT, "config/models.json"), JSON.stringify(list, null, 2) + "\n");
  return { total: list.length, added: [...after].filter((k) => !before.has(k)), removed: [...before].filter((k) => !after.has(k)), dropped };
}

/** Tiny paid request to each model; a model is "verified" if it answers correctly-ish within 60s. */
export async function probe(keys?: string[], concurrency = 6): Promise<{ ok: number; failed: number }> {
  if (!llmReady()) throw new Error("OPENROUTER_API_KEY / X402_PAYER_KEYPAIR not set");
  const list = models().filter((m) => !keys || keys.includes(m.key));
  let ok = 0, failed = 0;
  const q = list.slice();
  const save = db.prepare(`INSERT INTO model_health (key, verified, latency_ms, checked_ts, last_error, fails) VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT(key) DO UPDATE SET verified=excluded.verified, latency_ms=excluded.latency_ms, checked_ts=excluded.checked_ts, last_error=excluded.last_error`);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (q.length) {
      const m = q.shift()!;
      // 1000 tokens so models that think first still have room to answer (ask() sets low reasoning effort)
      const r = await ask(m.openrouter, "What is 17 + 25? Reply with only the number.", Date.now() + 90_000, 1000, null, "probe", "Answer briefly.");
      const good = !r.apiError && !r.timedOut && /\b42\b/.test(r.text);
      save.run(m.key, good ? 1 : 0, r.latencyMs, now(), good ? null : (r.apiError ?? (r.timedOut ? "timeout" : `unexpected reply: ${r.text.slice(0, 60)}`)));
      good ? ok++ : failed++;
    }
  }));
  return { ok, failed };
}

export interface Health { key: string; verified: number; latency_ms: number | null; checked_ts: number | null; last_error: string | null; disabled_until: number; fails: number }
export const healthOf = (key: string) => db.prepare("SELECT * FROM model_health WHERE key = ?").get(key) as Health | undefined;

/** Called after every duel. API failures pause the model: 6h, then 24h, then 72h while it keeps failing.
 *  A clean duel resets the count. */
export function noteDuelHealth(key: string, apiErrors: number, tasks: number) {
  if (apiErrors >= Math.max(1, Math.ceil(tasks * 0.3))) {
    const fails = (healthOf(key)?.fails ?? 0) + 1;
    const hours = fails >= 3 ? 72 : fails === 2 ? 24 : 6;
    db.prepare(`INSERT INTO model_health (key, verified, disabled_until, fails, last_error) VALUES (?, 1, ?, ?, 'API failures in a duel')
      ON CONFLICT(key) DO UPDATE SET disabled_until = excluded.disabled_until, fails = excluded.fails, last_error = excluded.last_error`).run(key, now() + hours * 3600, fails);
    log("models", `${key} paused for ${hours}h after ${apiErrors}/${tasks} API failures (failure #${fails} in a row)`);
  } else if ((healthOf(key)?.fails ?? 0) > 0) {
    db.prepare("UPDATE model_health SET fails = 0 WHERE key = ?").run(key);
  }
}

/** Short pause for a model found down right before a duel (no failure counted). */
export function pauseBriefly(key: string, minutes = 30, why = "provider down at pairing time") {
  db.prepare(`INSERT INTO model_health (key, verified, disabled_until, fails, last_error) VALUES (?, 1, ?, 0, ?)
    ON CONFLICT(key) DO UPDATE SET disabled_until = MAX(disabled_until, excluded.disabled_until), last_error = excluded.last_error`).run(key, now() + minutes * 60, why);
}

/** Verified, not paused, within the lane's price and speed limits. */
export function eligibleModels(lane: Lane): ModelInfo[] {
  const t = now();
  return models().filter((m) => {
    const h = healthOf(m.key);
    if (!h || !h.verified || h.disabled_until > t) return false;
    if (lane.maxOutputPrice !== undefined && (m.outPrice ?? 0) > lane.maxOutputPrice) return false;
    if (lane.maxProbeLatencyMs !== undefined && (h.latency_ms ?? 0) > lane.maxProbeLatencyMs) return false;
    // must be able to write the lane's full reply budget
    if (m.maxOut != null && m.maxOut < lane.maxTokens) return false;
    // the gateway's price for one call must fit the per-call spending cap, or every payment would be refused
    const q = m.quote?.[String(lane.maxTokens)];
    if (q !== undefined && q > env.x402MaxUsdPerCall) return false;
    return true;
  });
}

/** Deterministic pick of two different models for a window (same window = same pair after a restart). */
export function autoPair(lane: Lane, lockTs: number, pool: ModelInfo[]): [string, string] | null {
  if (pool.length < 2) return null;
  const keys = pool.map((m) => m.key).sort();
  const r = new Rng(new TextEncoder().encode(`${lane.key}:${lockTs}`.padEnd(32, "#").slice(0, 32)), "pair");
  const i = r.int(0, keys.length - 1);
  let j = r.int(0, keys.length - 2);
  if (j >= i) j++;
  return [keys[i], keys[j]];
}

/** Daily: refresh the catalog and probe models that are new or were checked more than 24h ago. */
export function startModelUpkeep() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await upkeep(); } finally { running = false; }
  };
  const upkeep = async () => {
    try {
      const s = await syncCatalog();
      if (s.added.length || s.removed.length) log("models", `catalog: ${s.total} models (+${s.added.length} / -${s.removed.length}), ${s.dropped.length} left out by the free checks`);
    } catch (e) { log("models", `catalog sync failed: ${(e as Error).message}`); }
    const stale = models().filter((m) => { const h = healthOf(m.key); return !h || !h.checked_ts || now() - h.checked_ts > 86400; }).map((m) => m.key);
    if (stale.length && llmReady()) {
      if (!env.openrouterApiKey) {
        // every test is a paid call: without USDC they would all fail and the models would wait a day for a retest
        const usd = await usdcBalance(payerKeypair().publicKey).catch(() => 0);
        if (usd < 0.5) { log("models", `x402 payer wallet holds $${usd.toFixed(2)} USDC: model tests wait until it has at least $0.50`); return; }
      }
      const r = await probe(stale).catch((e) => { log("models", `probe failed: ${(e as Error).message}`); return null; });
      if (r) log("models", `health check: ${r.ok} working, ${r.failed} not answering`);
    }
  };
  setTimeout(() => void run(), 10_000);
  setInterval(() => void run(), 6 * 3600 * 1000);
  // until at least two models are verified, look again every 10 minutes (e.g. right after the payer is funded)
  setInterval(() => { if (models().filter((m) => healthOf(m.key)?.verified).length < 2) void run(); }, 10 * 60 * 1000);
}
