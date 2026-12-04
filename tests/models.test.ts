import { test } from "node:test";
import assert from "node:assert/strict";
import { autoPair, filterCatalog, keyFor } from "../server/models.ts";

const t = 1_800_000_000;
const m = (id: string, out: number, extra: Record<string, unknown> = {}) => ({
  id, name: `Lab: ${id}`, created: t - 86400, context_length: 128000, expiration_date: null,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: String(out / 1e6) }, ...extra,
});

test("catalog filter keeps real text models from known labs only", () => {
  const list = filterCatalog([
    m("openai/gpt-6.2-sol", 10), m("openai/gpt-6.2-sol:batch", 5), m("openai/gpt-6.2-sol:free", 0.000001),
    m("anthropic/claude-fable-5.2", 40), m("google/gemini-4-neon-preview", 15), m("randomlab/finetune-x", 1),
    m("openai/gpt-5.5-pro", 180), m("qwen/old-model", 1, { created: t - 400 * 86400 }), m("x-ai/grok-img", 5, { architecture: { input_modalities: ["text"], output_modalities: ["image"] } }),
    m("deepseek/deepseek-v4.1-flash", 0.48, { expiration_date: "2026-12-31" }), m("z-ai/glm-5.4", 4.4, { context_length: 8000 }),
  ], 60, 365, t);
  assert.deepEqual(list.map((x) => x.openrouter).sort(), ["anthropic/claude-fable-5.2", "openai/gpt-6.2-sol"]);
  assert.equal(list.find((x) => x.key === "gpt-6.2-sol")?.org, "OpenAI");
  assert.equal(list.find((x) => x.key === "gpt-6.2-sol")?.name, "openai/gpt-6.2-sol");
});

test("model keys fit the 32-byte on-chain field", () => {
  assert.equal(keyFor("openai/gpt-6.2-astra"), "gpt-6.2-astra");
  const k = keyFor("someorg/an-extremely-long-model-name-that-goes-on-and-on");
  assert.ok(Buffer.byteLength(k) <= 32);
  assert.notEqual(k, keyFor("someorg/an-extremely-long-model-name-that-goes-on-and-on-v2"));
});

test("auto pairing: two different models, same window gives the same pair", () => {
  const lane = { key: "5m", label: "5 min", minutes: 5, tasks: 10, maxTokens: 4000, pairs: "auto" as const };
  const pool = ["a", "b", "c", "d", "e"].map((k) => ({ key: k, name: k, org: "x", openrouter: k }));
  for (let w = 0; w < 50; w++) {
    const p = autoPair(lane, 1_800_000_000 + w * 300, pool)!;
    assert.notEqual(p[0], p[1]);
    assert.deepEqual(p, autoPair(lane, 1_800_000_000 + w * 300, pool));
  }
  const seen = new Set(Array.from({ length: 50 }, (_, w) => autoPair(lane, 1_800_000_000 + w * 300, pool)!.join("|")));
  assert.ok(seen.size > 5, "pairs rotate");
  assert.equal(autoPair(lane, 1, pool.slice(0, 1)), null);
});

test("catalog filter drops models that cannot cap or finish a reply, and flags thinking models", () => {
  const list = filterCatalog([
    m("openai/a", 1, { supported_parameters: ["max_tokens", "reasoning"], top_provider: { max_completion_tokens: 32000 } }),
    m("openai/b", 1, { supported_parameters: ["temperature"] }), // cannot cap the reply
    m("openai/c", 1, { supported_parameters: ["max_tokens"], top_provider: { max_completion_tokens: 2048 } }), // too short for a lane
    m("openai/d", 1, { supported_parameters: ["max_completion_tokens"], top_provider: { max_completion_tokens: null } }),
    m("qwen/two-years-old", 1, { created: t - 700 * 86400 }),
  ], 60, 730, t);
  assert.deepEqual(list.map((x) => x.openrouter).sort(), ["openai/a", "openai/d", "qwen/two-years-old"]);
  assert.equal(list.find((x) => x.key === "a")?.reasoning, true);
  assert.equal(list.find((x) => x.key === "d")?.reasoning, false);
  assert.equal(list.find((x) => x.key === "a")?.maxOut, 32000);
});
