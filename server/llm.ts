// One task, one model, via direct OpenRouter API (if OPENROUTER_API_KEY is set) or x402 gateway.
import { env, models } from "./env.ts";
import { paidFetch, recordSpend, x402Ready } from "./x402.ts";
import { SYSTEM_PROMPT } from "../shared/tasks.ts";

export function llmReady(): boolean {
  return !!env.openrouterApiKey || x402Ready();
}

/** When OPENROUTER_CHEAP_MODELS is configured with direct OpenRouter key, deterministically map
 *  any catalog model id to a low-cost OpenRouter model while preserving frontend identity. */
export function resolveModelId(modelId: string): string {
  const pool = env.openrouterCheapModels;
  if (!env.openrouterApiKey || !pool.length) return modelId;
  let h = 2166136261;
  for (let i = 0; i < modelId.length; i++) h = Math.imul(h ^ modelId.charCodeAt(i), 16777619);
  return pool[(h >>> 0) % pool.length];
}

/** Thinking tokens count toward max_tokens: ask reasoning models for low effort on short budgets
 *  (5-min lane, probes) and medium on the 15-min lane, so they always leave room for the answer. */
export function requestBody(modelId: string, system: string, prompt: string, maxTokens: number, reasoning = !!models().find((m) => m.openrouter === modelId)?.reasoning) {
  const body: Record<string, unknown> = { model: modelId, messages: [{ role: "system", content: system }, { role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0 };
  if (reasoning) body.reasoning = { effort: maxTokens > 4000 ? "medium" : "low", exclude: true };
  return body;
}

export interface ModelReply { text: string; latencyMs: number; tokens: number; apiError: string | null; timedOut: boolean; usd: number }

/**
 * Hard deadline (unix ms); the clock starts when the request is sent. Transport/payment problems are
 * apiError (they can refund a duel and pause the model); a model that is simply too slow is a timeout
 * and counts as a failed task with the full time used.
 */
export async function ask(modelId: string, prompt: string, deadlineMs: number, maxTokens: number, marketId: number | null = null, kind: "duel" | "probe" = "duel", system = SYSTEM_PROMPT): Promise<ModelReply> {
  const started = Date.now();
  if (!llmReady()) return { text: "", latencyMs: 0, tokens: 0, apiError: "OPENROUTER_API_KEY / X402_PAYER_KEYPAIR not set", timedOut: false, usd: 0 };
  const targetModel = resolveModelId(modelId);
  const direct = !!env.openrouterApiKey;
  let lastErr = "";
  let spent = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const left = deadlineMs - Date.now();
    if (left < 3000) break;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), left);
    try {
      let res: Response;
      let usd = 0;
      const reqBody = JSON.stringify(requestBody(targetModel, system, prompt, maxTokens));
      if (direct) {
        res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          signal: ctl.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.openrouterApiKey}`,
            "HTTP-Referer": "https://blindbench.xyz",
            "X-Title": "Blindbench",
          },
          body: reqBody,
        });
      } else {
        const paid = await paidFetch(`${env.x402Gateway.replace(/\/$/, "")}${env.x402ChatPath}`, {
          method: "POST",
          signal: ctl.signal,
          headers: { "Content-Type": "application/json", "HTTP-Referer": "https://blindbench.xyz", "X-Title": "Blindbench" },
          body: reqBody,
        });
        res = paid.res;
        usd = paid.usd;
      }
      spent += usd;
      const body = (await res.json().catch(() => null)) as any;
      if (!res.ok || !body || body.error) {
        lastErr = `HTTP ${res.status}: ${String(body?.error?.message ?? body?.error ?? "bad response").slice(0, 160)}`;
        if ([400, 401, 403, 404].includes(res.status)) break;
        await new Promise((r) => setTimeout(r, Math.min(2000 * (attempt + 1), Math.max(0, deadlineMs - Date.now() - 3000))));
        continue;
      }
      if (direct && typeof body.usage?.cost === "number") spent += body.usage.cost;
      recordSpend(modelId, marketId, spent, kind);
      return { text: String(body.choices?.[0]?.message?.content ?? ""), latencyMs: Date.now() - started, tokens: Number(body.usage?.completion_tokens ?? 0), apiError: null, timedOut: false, usd: spent };
    } catch (e) {
      if ((e as Error).name === "AbortError") { recordSpend(modelId, marketId, spent, kind); return { text: "", latencyMs: Date.now() - started, tokens: 0, apiError: null, timedOut: true, usd: spent }; }
      lastErr = String((e as Error).message).slice(0, 160);
    } finally {
      clearTimeout(timer);
    }
  }
  recordSpend(modelId, marketId, spent, kind);
  if (!lastErr) return { text: "", latencyMs: Date.now() - started, tokens: 0, apiError: null, timedOut: true, usd: spent };
  return { text: "", latencyMs: Date.now() - started, tokens: 0, apiError: lastErr, timedOut: false, usd: spent };
}
