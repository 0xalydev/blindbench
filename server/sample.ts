// Dry run without the chain: npm run sample -- <modelA> <modelB> [taskCount]
// Runs a few freshly generated sealed tasks on both models through OpenRouter and prints the grading.
import crypto from "node:crypto";
import { modelByKey } from "./env.ts";
import { ask } from "./llm.ts";
import { grade } from "./grader.ts";
import { generateTasks } from "../shared/tasks.ts";

const [a = "gpt-6.2-sol", b = "gemini-4-neon", n = "5"] = process.argv.slice(2);
const tasks = generateTasks(crypto.randomBytes(32), 10).slice(0, Number(n));
let sa = 0, sb = 0, cost = 0;
for (const t of tasks) {
  const [ra, rb] = await Promise.all([a, b].map((k) => ask(modelByKey(k)?.openrouter ?? k, t.prompt, Date.now() + 240_000, 4000)));
  const [ga, gb] = await Promise.all([grade(t, ra.text), grade(t, rb.text)]);
  sa += ga.passed ? 1 : 0; sb += gb.passed ? 1 : 0; cost += ra.usd + rb.usd;
  console.log(`${t.id} ${t.kind.padEnd(7)} ${t.title.padEnd(26)} A ${ga.passed ? "PASS" : "fail"} (${ra.apiError ?? ga.detail}, ${ra.latencyMs}ms) | B ${gb.passed ? "PASS" : "fail"} (${rb.apiError ?? gb.detail}, ${rb.latencyMs}ms)`);
}
console.log(`\n${a} ${sa} - ${sb} ${b}   (paid ${cost.toFixed(4)} USDC via x402)`);
