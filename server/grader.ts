// Grades one model reply against one sealed task. Pure code, no judges.
//  code    -> runs the reply's solve() inside a QuickJS sandbox (no I/O, memory + time limits) against hidden tests
//  math    -> compares the final "ANSWER:" line with the exact answer
//  logic   -> same as math
//  sql     -> runs the query on an in-memory SQLite (sql.js) copy of the task's database and compares rows
//  parsing -> parses the JSON block and compares it with the expected value
import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSWASMModule } from "quickjs-emscripten";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import type { Task, CodeExpected, AnswerExpected, SqlExpected, JsonExpected } from "../shared/tasks.ts";

export interface Grade { passed: boolean; detail: string; extracted: string }

let qjs: QuickJSWASMModule | null = null;
let SQL: SqlJsStatic | null = null;
async function engines() {
  qjs ??= await getQuickJS();
  SQL ??= await initSqlJs();
  return { qjs, SQL };
}

export function extractBlock(text: string, langs: string[]): string | null {
  const re = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  let any: string | null = null;
  let hit: string | null = null;
  while ((m = re.exec(text))) {
    const lang = m[1].toLowerCase();
    if (langs.includes(lang)) hit = m[2];
    else if (any === null) any = m[2];
  }
  return (hit ?? any)?.trim() ?? null;
}

export function extractAnswer(text: string): string | null {
  const all = [...text.matchAll(/ANSWER\s*[:：]\s*(.+)/gi)];
  if (!all.length) return null;
  return all[all.length - 1][1].replace(/\\boxed\{([^}]*)\}/g, "$1").replace(/[*`$\\]/g, "").trim().replace(/[.。]+$/, "").trim();
}

function sameAnswer(got: string, exp: AnswerExpected): boolean {
  if (exp.numeric) {
    const g = got.replace(/[,\s_]/g, "").replace(/degrees?|°/gi, "");
    const e = exp.answer;
    if (/^-?\d+$/.test(e) && /^-?\d+$/.test(g)) return BigInt(g) === BigInt(e);
    const gn = Number(g), en = Number(e);
    return Number.isFinite(gn) && Math.abs(gn - en) <= 1e-9 * Math.max(1, Math.abs(en));
  }
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "").replace(/^\(|\)$/g, "");
  return norm(got) === norm(exp.answer);
}

const normCell = (v: unknown) => (typeof v === "number" ? Math.round(v * 100) / 100 : v === null ? null : String(v).trim());
function normalizeJson(v: unknown): unknown {
  if (typeof v === "number") return Math.round(v * 100) / 100;
  if (Array.isArray(v)) return v.map(normalizeJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, normalizeJson(x)]));
  return v;
}

async function gradeCode(reply: string, exp: CodeExpected): Promise<Grade> {
  const code = extractBlock(reply, ["javascript", "js", "typescript", "ts"]);
  if (!code || !/function\s+solve|solve\s*=/.test(code)) return { passed: false, detail: "no solve() function found", extracted: code ?? "" };
  const { qjs } = await engines();
  const rt = qjs.newRuntime();
  rt.setMemoryLimit(64 * 1024 * 1024);
  rt.setMaxStackSize(1024 * 1024);
  rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 3000));
  const vm = rt.newContext();
  try {
    const harness = `${code}\n;(function(){const T=${JSON.stringify(exp.tests.map((t) => t.args))};const R=[];for(const a of T){try{R.push(JSON.stringify(solve(...a)))}catch(e){R.push("__ERR__")}}return JSON.stringify(R)})()`;
    const res = vm.evalCode(harness);
    if (res.error) {
      const err = vm.dump(res.error);
      res.error.dispose();
      return { passed: false, detail: `runtime error: ${String(err?.message ?? err).slice(0, 120)}`, extracted: code };
    }
    const out = JSON.parse(vm.dump(res.value)) as string[];
    res.value.dispose();
    let ok = 0;
    exp.tests.forEach((t, i) => { if (out[i] === JSON.stringify(t.out)) ok++; });
    return { passed: ok === exp.tests.length, detail: `${ok}/${exp.tests.length} tests passed`, extracted: code };
  } catch (e) {
    return { passed: false, detail: `sandbox error: ${String((e as Error).message).slice(0, 120)}`, extracted: code };
  } finally {
    vm.dispose();
    rt.dispose();
  }
}

async function gradeSql(reply: string, exp: SqlExpected): Promise<Grade> {
  const q = extractBlock(reply, ["sql", "sqlite"]);
  if (!q) return { passed: false, detail: "no SQL block found", extracted: "" };
  const query = q.trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(query) || query.includes(";")) return { passed: false, detail: "must be a single SELECT", extracted: q };
  const { SQL } = await engines();
  const db = new SQL.Database();
  try {
    db.run(exp.setup);
    const res = db.exec(query);
    const rows = (res[0]?.values ?? []).map((r) => r.map(normCell));
    const want = exp.rows.map((r) => r.map(normCell));
    if (rows.length && want.length && rows[0].length !== want[0].length) return { passed: false, detail: `expected ${want[0].length} columns, got ${rows[0].length}`, extracted: q };
    const key = (r: unknown[]) => JSON.stringify(r);
    const a = rows.map(key), b = want.map(key);
    if (!exp.ordered) { a.sort(); b.sort(); }
    const pass = a.length === b.length && a.every((x, i) => x === b[i]);
    return { passed: pass, detail: pass ? `${rows.length} rows match` : `rows differ (got ${rows.length}, expected ${want.length})`, extracted: q };
  } catch (e) {
    return { passed: false, detail: `SQL error: ${String((e as Error).message).slice(0, 120)}`, extracted: q };
  } finally {
    db.close();
  }
}

function gradeJson(reply: string, exp: JsonExpected): Grade {
  let raw = extractBlock(reply, ["json"]);
  if (!raw) { const m = reply.match(/[{[][\s\S]*[}\]]/); raw = m ? m[0] : null; }
  if (!raw) return { passed: false, detail: "no JSON found", extracted: "" };
  try {
    const got = JSON.parse(raw);
    const pass = JSON.stringify(normalizeJson(got)) === JSON.stringify(normalizeJson(exp.json));
    return { passed: pass, detail: pass ? "JSON matches" : "JSON differs", extracted: raw };
  } catch {
    return { passed: false, detail: "invalid JSON", extracted: raw };
  }
}

export async function grade(task: Task, reply: string): Promise<Grade> {
  switch (task.kind) {
    case "code": return gradeCode(reply, task.expected as CodeExpected);
    case "sql": return gradeSql(reply, task.expected as SqlExpected);
    case "parsing": return gradeJson(reply, task.expected as JsonExpected);
    default: {
      const got = extractAnswer(reply);
      if (got === null) return { passed: false, detail: "no ANSWER line", extracted: "" };
      const exp = task.expected as AnswerExpected;
      const pass = sameAnswer(got, exp);
      return { passed: pass, detail: pass ? "exact match" : `expected ${exp.answer}`, extracted: got };
    }
  }
}

/** Reference solution text for each task (used by tests to prove every task is solvable by the grader). */
export function referenceReply(task: Task): string {
  switch (task.kind) {
    case "math":
    case "logic": return `ANSWER: ${(task.expected as AnswerExpected).answer}`;
    case "parsing": return "```json\n" + JSON.stringify((task.expected as JsonExpected).json) + "\n```";
    default: return "";
  }
}
