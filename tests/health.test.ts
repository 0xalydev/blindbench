import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

process.env.DB_PATH = path.join(os.tmpdir(), `bb-health-${process.pid}-${Date.now()}.db`);
const { now } = await import("../server/db.ts");
const M = await import("../server/models.ts");
const { requestBody } = await import("../server/llm.ts");

test("thinking models get a reasoning effort so the answer always fits in max_tokens", () => {
  assert.deepEqual(requestBody("x/y", "sys", "q", 4000, true).reasoning, { effort: "low", exclude: true });
  assert.deepEqual(requestBody("x/y", "sys", "q", 8000, true).reasoning, { effort: "medium", exclude: true });
  assert.equal(requestBody("x/y", "sys", "q", 4000, false).reasoning, undefined);
  assert.equal(requestBody("x/y", "sys", "q", 4000, false).max_tokens, 4000);
});

test("a failing model is paused longer each time, and a clean duel resets it", () => {
  const h = () => M.healthOf("m1")!;
  M.noteDuelHealth("m1", 5, 10);
  assert.equal(h().fails, 1); assert.ok(Math.abs(h().disabled_until - (now() + 6 * 3600)) < 5);
  M.noteDuelHealth("m1", 5, 10);
  assert.equal(h().fails, 2); assert.ok(Math.abs(h().disabled_until - (now() + 24 * 3600)) < 5);
  M.noteDuelHealth("m1", 5, 10);
  assert.equal(h().fails, 3); assert.ok(Math.abs(h().disabled_until - (now() + 72 * 3600)) < 5);
  M.noteDuelHealth("m1", 0, 10);
  assert.equal(h().fails, 0);
  M.pauseBriefly("m2", 30);
  assert.ok(Math.abs(M.healthOf("m2")!.disabled_until - (now() + 1800)) < 5);
  assert.equal(M.healthOf("m2")!.fails, 0);
});
