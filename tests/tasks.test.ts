import { test } from "node:test";
import assert from "node:assert/strict";
import { generateTasks, MIX, TASK_COUNT, taskSetFingerprint, type CodeExpected, type SqlExpected } from "../shared/tasks.ts";
import { grade, referenceReply } from "../server/grader.ts";
import { commitment, toHex } from "../shared/protocol.ts";
import { sha256 } from "@noble/hashes/sha2";

const seeds = Array.from({ length: 12 }, (_, i) => sha256(new TextEncoder().encode("seed-" + i)));

// reference SQL for each template, proves the JS-computed expected rows are what SQLite returns
const REF_SQL: Record<string, (prompt: string) => string> = {
  revenueByCity: () => "SELECT c.city, SUM(oi.qty*p.price) AS revenue FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN customers c ON c.id=o.customer_id JOIN products p ON p.id=oi.product_id WHERE o.status='paid' GROUP BY c.city ORDER BY revenue DESC, c.city ASC",
  ordersByStatus: () => "SELECT status, COUNT(*) FROM orders GROUP BY status",
  noOrders: () => "SELECT COUNT(*) FROM customers WHERE id NOT IN (SELECT customer_id FROM orders)",
  qtyByCategory: (p) => { const m = p.match(/dated in (\d{4}-\d{2})/)![1]; return `SELECT p.category, SUM(oi.qty) FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN products p ON p.id=oi.product_id WHERE o.status='paid' AND substr(o.order_date,1,7)='${m}' GROUP BY p.category`; },
  topProduct: () => "SELECT p.name FROM order_items oi JOIN products p ON p.id=oi.product_id GROUP BY p.name ORDER BY SUM(oi.qty) DESC, p.name ASC LIMIT 1",
  frequentBuyers: (p) => { const k = p.match(/more than (\d+) orders/)![1]; return `SELECT c.name FROM customers c JOIN orders o ON o.customer_id=c.id GROUP BY c.id HAVING COUNT(*) > ${k} ORDER BY c.name`; },
};

test("40 tasks with the right mix, deterministic", () => {
  for (const s of seeds.slice(0, 4)) {
    const t1 = generateTasks(s), t2 = generateTasks(s);
    assert.equal(t1.length, TASK_COUNT);
    assert.equal(taskSetFingerprint(t1), taskSetFingerprint(t2));
    for (const k of Object.keys(MIX) as (keyof typeof MIX)[]) assert.equal(t1.filter((t) => t.kind === k).length, MIX[k]);
    assert.deepEqual(t1.map((t) => t.id), Array.from({ length: 40 }, (_, i) => `T-${String(i + 1).padStart(2, "0")}`));
  }
  assert.notEqual(taskSetFingerprint(generateTasks(seeds[0])), taskSetFingerprint(generateTasks(seeds[1])));
});

test("commitment matches the program's formula", () => {
  const seed = new Uint8Array(32).fill(7), salt = new Uint8Array(32).fill(9);
  const c = toHex(commitment(seed, salt));
  assert.equal(c.length, 64);
  assert.equal(c, toHex(sha256(new Uint8Array([...new TextEncoder().encode("blindbench:v1"), ...seed, ...salt]))));
});

test("every task is gradable: reference answers pass, junk fails", async () => {
  for (const s of seeds) {
    for (const t of generateTasks(s)) {
      let good = "";
      if (t.kind === "code") {
        const ex = t.expected as CodeExpected;
        const table = Object.fromEntries(ex.tests.map((x) => [JSON.stringify(x.args), x.out]));
        good = "```javascript\nconst TABLE = " + JSON.stringify(table) + ";\nfunction solve(...args){ return TABLE[JSON.stringify(args)]; }\n```";
      } else if (t.kind === "sql") {
        good = "Here you go:\n```sql\n" + REF_SQL[t.template](t.prompt) + ";\n```";
      } else good = "some reasoning...\n" + referenceReply(t);
      const g = await grade(t, good);
      assert.ok(g.passed, `${t.kind}/${t.template} should pass: ${g.detail}`);
      const bad = await grade(t, t.kind === "code" ? "```js\nfunction solve(){ return 12345; }\n```" : t.kind === "sql" ? "```sql\nSELECT 'zzz' AS z\n```" : "ANSWER: zzz\n```json\n{\"x\":1}\n```");
      assert.ok(!bad.passed, `${t.kind}/${t.template} junk must fail`);
    }
  }
});

test("sandbox stops infinite loops and blocks escapes", async () => {
  const t = generateTasks(seeds[0]).find((x) => x.kind === "code")!;
  const loop = await grade(t, "```js\nfunction solve(){ while(true){} }\n```");
  assert.equal(loop.passed, false);
  const esc = await grade(t, "```js\nfunction solve(){ return typeof require + typeof process + typeof fetch; }\n```");
  assert.equal(esc.passed, false);
});

test("answer extraction handles common reply styles", async () => {
  const { extractAnswer } = await import("../server/grader.ts");
  assert.equal(extractAnswer("blah\n**ANSWER: 1,234.**"), "1,234");
  assert.equal(extractAnswer("ANSWER: 5\nthinking more\nANSWER: \\boxed{42}"), "42");
  assert.equal(extractAnswer("Answer: `Tuesday`"), "Tuesday");
  assert.equal(extractAnswer("no final line"), null);
});

test("5-minute duels: 10 tasks with a 3/3/2/1/1 mix, all gradable", async () => {
  const { mixFor } = await import("../shared/tasks.ts");
  assert.deepEqual(mixFor(10), { code: 3, math: 3, logic: 2, sql: 1, parsing: 1 });
  assert.equal(Object.values(mixFor(20)).reduce((a, b) => a + b, 0), 20);
  for (const s of seeds.slice(0, 4)) {
    const ts = generateTasks(s, 10);
    assert.equal(ts.length, 10);
    for (const t of ts.filter((x) => x.kind === "math" || x.kind === "logic" || x.kind === "parsing")) assert.ok((await grade(t, referenceReply(t))).passed);
  }
});

test("winner rule matches the program: tasks, then speed, else refund", async () => {
  const { decideWinner } = await import("../shared/protocol.ts");
  assert.equal(decideWinner(30, 20, 9, 1), 1);
  assert.equal(decideWinner(20, 30, 1, 9), 2);
  assert.equal(decideWinner(25, 25, 100, 90), 2);
  assert.equal(decideWinner(25, 25, 80, 90), 1);
  assert.equal(decideWinner(25, 25, 90, 90), 0);
});
