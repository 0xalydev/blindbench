// Sealed task generator, version 1.
// Every duel's 40 tasks (and their correct answers) come from a 32-byte seed. The seed is
// committed on Solana before betting opens and revealed at settlement, so anyone can
// regenerate the exact same tasks here and check nothing was swapped.
import { sha256 } from "@noble/hashes/sha2";

export const GENERATOR_VERSION = "v1";
export type Kind = "code" | "math" | "logic" | "sql" | "parsing";
export const MIX: Record<Kind, number> = { code: 12, math: 10, logic: 8, sql: 6, parsing: 4 };
export const TASK_COUNT = 40;
const KINDS: Kind[] = ["code", "math", "logic", "sql", "parsing"];
/** Task mix for a duel of `count` tasks: 40 -> 12/10/8/6/4, 10 -> 3/3/2/1/1, otherwise proportional. */
export function mixFor(count: number): Record<Kind, number> {
  if (count === 40) return { ...MIX };
  if (count === 10) return { code: 3, math: 3, logic: 2, sql: 1, parsing: 1 };
  const raw = KINDS.map((k) => (MIX[k] * count) / TASK_COUNT);
  const out = raw.map(Math.floor);
  let left = count - out.reduce((a, b) => a + b, 0);
  KINDS.map((_, i) => i).sort((i, j) => raw[j] - out[j] - (raw[i] - out[i]) || i - j).forEach((i) => { if (left > 0) { out[i]++; left--; } });
  return Object.fromEntries(KINDS.map((k, i) => [k, out[i]])) as Record<Kind, number>;
}

export interface CodeExpected { fn: "solve"; tests: { args: unknown[]; out: unknown }[] }
export interface AnswerExpected { answer: string; numeric: boolean }
export interface SqlExpected { setup: string; rows: (string | number)[][]; ordered: boolean }
export interface JsonExpected { json: unknown }
export interface Task {
  id: string; // T-01..T-40
  kind: Kind;
  template: string;
  title: string;
  prompt: string;
  expected: CodeExpected | AnswerExpected | SqlExpected | JsonExpected;
}

// ---------- deterministic rng (sfc32 seeded by sha256) ----------
export class Rng {
  private a: number; private b: number; private c: number; private d: number;
  constructor(seed: Uint8Array, label: string) {
    const h = sha256(new Uint8Array([...seed, ...new TextEncoder().encode(label)]));
    const v = new DataView(h.buffer, h.byteOffset, h.byteLength);
    this.a = v.getUint32(0); this.b = v.getUint32(4); this.c = v.getUint32(8); this.d = v.getUint32(12);
    for (let i = 0; i < 12; i++) this.next();
  }
  next(): number {
    this.a >>>= 0; this.b >>>= 0; this.c >>>= 0; this.d >>>= 0;
    let t = (this.a + this.b) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.d = (this.d + 1) | 0;
    t = (t + this.d) | 0;
    this.c = (this.c + t) | 0;
    return (t >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  pick<T>(arr: readonly T[]): T { return arr[this.int(0, arr.length - 1)]; }
  shuffle<T>(arr: T[]): T[] {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = this.int(0, i); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  word(len: number, alphabet = "abcdefghijklmnopqrstuvwxyz"): string {
    let s = ""; for (let i = 0; i < len; i++) s += alphabet[this.int(0, alphabet.length - 1)]; return s;
  }
  ints(n: number, lo: number, hi: number): number[] { return Array.from({ length: n }, () => this.int(lo, hi)); }
}

const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const gcd = (a: number, b: number): number => (b === 0 ? Math.abs(a) : gcd(b, a % b));
const CODE_FMT = "Reply with exactly one ```javascript code block that defines `function solve(...)`. Plain JavaScript only: no imports, no console output, no network.";
const ANS_FMT = "Work it out, then finish with a final line in the form `ANSWER: <value>`.";
const SQL_FMT = "Reply with exactly one ```sql code block containing a single SQLite SELECT query.";
const JSON_FMT = "Reply with exactly one ```json code block that contains only the JSON value.";

// ---------- code templates ----------
type Gen = (r: Rng) => Omit<Task, "id" | "kind" | "template">;

function codeTask(title: string, spec: string, sig: string, tests: { args: unknown[]; out: unknown }[]): Omit<Task, "id" | "kind" | "template"> {
  const ex = tests.slice(0, 2).map((t) => `solve(${t.args.map((a) => JSON.stringify(a)).join(", ")}) === ${JSON.stringify(t.out)}`).join("\n");
  return {
    title,
    prompt: `Write a JavaScript function \`${sig}\`.\n\n${spec}\n\nExamples (deep equality):\n${ex}\n\nIt will be run against hidden tests.\n\n${CODE_FMT}`,
    expected: { fn: "solve", tests },
  };
}

const CODE: Record<string, Gen> = {
  sumDivisible(r) {
    const k = r.int(2, 9);
    const f = (a: number[]) => a.filter((x) => x % k === 0).reduce((s, x) => s + x, 0);
    const tests = Array.from({ length: 9 }, (_, i) => { const a = r.ints(i === 8 ? 0 : r.int(1, 12), -60, 60); return { args: [a], out: f(a) }; });
    return codeTask("Sum of multiples", `Return the sum of the numbers in the array \`nums\` that are divisible by ${k} (negative numbers count, 0 counts). An empty array gives 0.`, "solve(nums)", tests);
  },
  runLength(r) {
    const f = (s: string) => { let o = ""; for (let i = 0; i < s.length;) { let j = i; while (j < s.length && s[j] === s[i]) j++; o += s[i] + (j - i); i = j; } return o; };
    const tests = Array.from({ length: 9 }, (_, i) => { let s = ""; const n = i === 8 ? 0 : r.int(1, 7); for (let j = 0; j < n; j++) s += r.word(1, "abcde").repeat(r.int(1, 4)); return { args: [s], out: f(s) }; });
    return codeTask("Run-length encoding", "Encode the lowercase string `s` by writing each run of the same letter as the letter followed by the run length, e.g. \"aaabcc\" becomes \"a3b1c2\". Runs of 10 or more are written with the full number (\"a12\"). The empty string encodes to \"\".", "solve(s)", tests);
  },
  recurrence(r) {
    const p = r.int(0, 9), q = r.int(1, 9), x = r.int(2, 7), m = r.pick([97, 1009, 10007, 65537]);
    const f = (n: number) => { let a = p % m, b = q % m; if (n === 0) return a; for (let i = 2; i <= n; i++) { const c = (x * b + a) % m; a = b; b = c; } return b; };
    const tests = [0, 1, ...r.ints(7, 2, 80)].map((n) => ({ args: [n], out: f(n) }));
    return codeTask("Recurrence", `Sequence: a(0) = ${p}, a(1) = ${q}, and a(n) = (${x} * a(n-1) + a(n-2)) mod ${m} for n >= 2. Return a(n) for integer n >= 0.`, "solve(n)", tests);
  },
  rotate(r) {
    const f = (a: number[], k: number) => { if (a.length === 0) return []; const s = k % a.length; return [...a.slice(s), ...a.slice(0, s)]; };
    const tests = Array.from({ length: 9 }, (_, i) => { const a = r.ints(i === 8 ? 0 : r.int(1, 9), 0, 99); const k = r.int(0, 25); return { args: [a, k], out: f(a, k) }; });
    return codeTask("Rotate left", "Return a new array: `arr` rotated left by `k` positions (k >= 0, k may be larger than the length). An empty array returns [].", "solve(arr, k)", tests);
  },
  topK(r) {
    const k = r.int(2, 4);
    const names = ["ana", "bo", "cy", "dee", "eli", "fay", "gus", "hal", "ivy", "jo", "kai", "lu"];
    const f = (rows: [string, number][]) => rows.slice().sort((x, y) => y[1] - x[1] || cmp(x[0], y[0])).slice(0, k).map((x) => x[0]);
    const tests = Array.from({ length: 8 }, () => { const rows = r.shuffle(names).slice(0, r.int(1, 8)).map((n) => [n, r.int(1, 9)] as [string, number]); return { args: [rows], out: f(rows) }; });
    return codeTask("Top scorers", `\`rows\` is an array of [name, score] pairs. Return the names of the top ${k} rows ordered by score descending; equal scores are ordered by name ascending (plain string comparison). If there are fewer than ${k} rows return all of them in that order.`, "solve(rows)", tests);
  },
  caesar(r) {
    const s = r.int(1, 25);
    const f = (t: string) => t.replace(/[a-zA-Z]/g, (c) => { const b = c <= "Z" ? 65 : 97; return String.fromCharCode(((c.charCodeAt(0) - b + s) % 26) + b); });
    const tests = Array.from({ length: 8 }, () => { const t = Array.from({ length: r.int(1, 4) }, () => r.word(r.int(1, 6), "abcxyzABCXYZmnoMNO")).join(r.pick([" ", ", ", "! ", "-"])); return { args: [t], out: f(t) }; });
    return codeTask("Caesar shift", `Shift every English letter in \`text\` forward by ${s} places in the alphabet, wrapping from z to a and keeping upper/lower case. Every other character stays as it is.`, "solve(text)", tests);
  },
  islands(r) {
    const f = (g: string[]) => { const h = g.length, w = h ? g[0].length : 0; const seen = new Set<number>(); let c = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (g[y][x] !== "1" || seen.has(y * w + x)) continue; c++; const st = [[y, x]]; seen.add(y * w + x); while (st.length) { const [cy, cx] = st.pop()!; for (const [dy, dx] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const ny = cy + dy, nx = cx + dx; if (ny >= 0 && ny < h && nx >= 0 && nx < w && g[ny][nx] === "1" && !seen.has(ny * w + nx)) { seen.add(ny * w + nx); st.push([ny, nx]); } } } } return c; };
    const tests = Array.from({ length: 8 }, () => { const h = r.int(1, 6), w = r.int(1, 7); const g = Array.from({ length: h }, () => r.word(w, "0011")); return { args: [g], out: f(g) }; });
    return codeTask("Count islands", "`grid` is an array of equal-length strings made of '0' and '1'. Count the groups of '1' cells connected up, down, left or right (not diagonally).", "solve(grid)", tests);
  },
  brackets(r) {
    const pairs = r.shuffle(["()", "[]", "{}", "<>"]).slice(0, 3);
    const opens = pairs.map((p) => p[0]).join(""), closes = pairs.map((p) => p[1]).join("");
    const f = (s: string) => { const st: string[] = []; for (const c of s) { const o = opens.indexOf(c), cl = closes.indexOf(c); if (o >= 0) st.push(c); else if (cl >= 0) { if (st.pop() !== opens[cl]) return false; } } return st.length === 0; };
    const tests = Array.from({ length: 10 }, (_, i) => {
      let s = "";
      if (i % 2 === 0) { const st: number[] = []; for (let j = 0; j < r.int(1, 6); j++) { const p = r.int(0, 2); s += opens[p] + r.word(r.int(0, 1), "ab"); st.push(p); } while (st.length) s += closes[st.pop()!]; }
      else s = r.word(r.int(1, 8), opens + closes + "ab");
      return { args: [s], out: f(s) };
    });
    return codeTask("Balanced brackets", `Return true if every bracket in \`s\` is properly matched and nested, else false. The bracket pairs are ${pairs.map((p) => `"${p}"`).join(", ")}. All other characters (including any other bracket symbols) are ignored.`, "solve(s)", tests);
  },
  longestRun(r) {
    const f = (a: number[]) => { let best = 0, cur = 0; for (let i = 0; i < a.length; i++) { cur = i > 0 && a[i] > a[i - 1] ? cur + 1 : 1; best = Math.max(best, cur); } return best; };
    const tests = Array.from({ length: 9 }, (_, i) => { const a = r.ints(i === 8 ? 0 : r.int(1, 12), 0, 20); return { args: [a], out: f(a) }; });
    return codeTask("Longest rising run", "Return the length of the longest run of consecutive elements in `nums` where each element is strictly greater than the one before it. A single element is a run of 1; an empty array gives 0.", "solve(nums)", tests);
  },
  toBase(r) {
    const b = r.pick([3, 5, 7, 9, 11, 13, 16]);
    const tests = [0, ...r.ints(8, 1, 5_000_000)].map((n) => ({ args: [n], out: n.toString(b) }));
    return codeTask("Base conversion", `Return the base-${b} representation of the non-negative integer \`n\` as a string, using digits 0-9 then lowercase letters a-z for values 10 and up. 0 gives "0".`, "solve(n)", tests);
  },
  mergeIntervals(r) {
    const f = (iv: number[][]) => { const s = iv.map((x) => x.slice()).sort((a, b) => a[0] - b[0] || a[1] - b[1]); const out: number[][] = []; for (const x of s) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push(x); } return out; };
    const tests = Array.from({ length: 8 }, () => { const iv = Array.from({ length: r.int(1, 6) }, () => { const a = r.int(0, 30); return [a, a + r.int(0, 8)]; }); return { args: [iv], out: f(iv) }; });
    return codeTask("Merge intervals", "`intervals` is an array of [start, end] pairs (start <= end, any order). Merge every pair of intervals that overlap or touch (e.g. [1,3] and [3,5] become [1,5]) and return the result sorted by start.", "solve(intervals)", tests);
  },
  spiral(r) {
    const f = (m: number[][]) => { const out: number[] = []; let t = 0, b = m.length - 1, l = 0, rr = m.length ? m[0].length - 1 : -1; while (t <= b && l <= rr) { for (let i = l; i <= rr; i++) out.push(m[t][i]); t++; for (let i = t; i <= b; i++) out.push(m[i][rr]); rr--; if (t <= b) { for (let i = rr; i >= l; i--) out.push(m[b][i]); b--; } if (l <= rr) { for (let i = b; i >= t; i--) out.push(m[i][l]); l++; } } return out; };
    const tests = Array.from({ length: 8 }, () => { const h = r.int(1, 5), w = r.int(1, 5); const m = Array.from({ length: h }, () => r.ints(w, 0, 9)); return { args: [m], out: f(m) }; });
    return codeTask("Spiral order", "`matrix` is a non-empty rectangular array of number arrays. Return its elements in clockwise spiral order starting from the top-left corner.", "solve(matrix)", tests);
  },
  wordFreq(r) {
    const vocab = ["sun", "moon", "star", "sky", "rain", "wind", "fog", "snow"];
    const f = (t: string) => { const c = new Map<string, number>(); for (const w of t.toLowerCase().split(/[^a-z]+/).filter(Boolean)) c.set(w, (c.get(w) ?? 0) + 1); let best = "", n = 0; for (const [w, k] of c) if (k > n || (k === n && w < best)) { best = w; n = k; } return best; };
    const tests = Array.from({ length: 8 }, (_, i) => { const t = i === 7 ? "" : Array.from({ length: r.int(1, 10) }, () => { const w = r.pick(vocab); return r.int(0, 3) === 0 ? w.toUpperCase() : w; }).join(r.pick([" ", ", ", "; ", "... "])); return { args: [t], out: f(t) }; });
    return codeTask("Most common word", "Split `text` into words (runs of letters a-z, case-insensitive), lowercase them and return the most frequent word. On a tie return the alphabetically first word. If there are no words return \"\".", "solve(text)", tests);
  },
  persistence(r) {
    const f = (n: number) => { let c = 0; while (n >= 10) { n = String(n).split("").reduce((p, d) => p * Number(d), 1); c++; } return c; };
    const tests = [7, 39, ...r.ints(7, 10, 99_999_999)].map((n) => ({ args: [n], out: f(n) }));
    return codeTask("Multiplicative persistence", "Return how many times you must replace the non-negative integer `n` by the product of its decimal digits until it is a single digit. A single digit gives 0 (e.g. 39 -> 27 -> 14 -> 4 gives 3).", "solve(n)", tests);
  },
};

// ---------- math templates (exact answers) ----------
const ans = (title: string, text: string, answer: string | number | bigint, numeric = true): Omit<Task, "id" | "kind" | "template"> =>
  ({ title, prompt: `${text}\n\n${ANS_FMT}`, expected: { answer: String(answer), numeric } });

function modPow(b: bigint, e: bigint, m: bigint) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function factorial(n: number) { let f = 1n; for (let i = 2n; i <= BigInt(n); i++) f *= i; return f; }
function primesBelow(n: number) { const s = new Uint8Array(n); const out: number[] = []; for (let i = 2; i < n; i++) { if (!s[i]) { out.push(i); for (let j = i * i; j < n; j += i) s[j] = 1; } } return out; }

const MATH: Record<string, Gen> = {
  modpow(r) { const a = r.int(2, 999), b = r.int(10_000, 2_000_000), m = r.pick([1_000_003, 998_244_353, 1_000_000_007, 7919]); return ans("Modular power", `Compute ${a}^${b} mod ${m}.`, modPow(BigInt(a), BigInt(b), BigInt(m))); },
  inclusion(r) { const N = r.int(10_000, 999_999), p = r.pick([3, 4, 6, 7]), q = r.pick([5, 9, 11, 13]), z = r.pick([15, 21, 35, 77]); let c = 0; for (let i = 1; i <= N; i++) if ((i % p === 0 || i % q === 0) && i % z !== 0) c++; return ans("Counting multiples", `How many integers from 1 to ${N} (inclusive) are divisible by ${p} or by ${q}, but are not divisible by ${z}?`, c); },
  factDigits(r) { const n = r.int(25, 70); const s = factorial(n).toString().split("").reduce((t, d) => t + Number(d), 0); return ans("Digits of a factorial", `What is the sum of the decimal digits of ${n}! (${n} factorial)?`, s); },
  binom(r) { const n = r.int(40, 120), k = r.int(5, 30); let c = 1n; for (let i = 0; i < k; i++) c = (c * BigInt(n - i)) / BigInt(i + 1); return ans("Binomial coefficient", `Compute C(${n}, ${k}) mod 1000000007, where C is "n choose k".`, c % 1_000_000_007n); },
  linear(r) { let x: number, y: number, a1: number, b1: number, a2: number, b2: number; do { x = r.int(-40, 40); y = r.int(-40, 40); a1 = r.int(-9, 9); b1 = r.int(-9, 9); a2 = r.int(-9, 9); b2 = r.int(-9, 9); } while (a1 * b2 - a2 * b1 === 0); const s = (a: number, b: number) => `${a}x ${b < 0 ? "-" : "+"} ${Math.abs(b)}y = ${a * x + b * y}`; return ans("Linear system", `Solve for integers x and y:\n${s(a1, b1)}\n${s(a2, b2)}\nGive the answer as x,y (for example: 3,-7).`, `${x},${y}`, false); },
  lcm(r) { const nums = r.ints(5, 2, 40); const l = nums.reduce((a, b) => (a / gcd(a, b)) * b, 1); return ans("Least common multiple", `What is the least common multiple of ${nums.join(", ")}?`, l); },
  primeSum(r) { const N = r.int(2_000, 30_000); return ans("Sum of primes", `What is the sum of all prime numbers less than ${N}?`, primesBelow(N).reduce((a, b) => a + b, 0)); },
  trailingZeros(r) { const N = r.int(100_000, 1_000_000_000); let z = 0, p = 5; while (p <= N) { z += Math.floor(N / p); p *= 5; } return ans("Trailing zeros", `How many trailing zeros does ${N}! have when written in base 10?`, z); },
  divisors(r) { const ps = r.shuffle([2, 3, 5, 7, 11, 13]).slice(0, 4); const es = ps.map(() => r.int(1, 4)); const N = ps.reduce((n, p, i) => n * BigInt(p) ** BigInt(es[i]), 1n); return ans("Counting divisors", `How many positive divisors does ${N} have?`, es.reduce((a, e) => a * (e + 1), 1)); },
  cubes(r) { const n = r.int(1_000, 99_999); const s = (BigInt(n) * BigInt(n + 1) / 2n) ** 2n; return ans("Sum of cubes", `What is 1^3 + 2^3 + 3^3 + ... + ${n}^3?`, s); },
  fibTail(r) { const n = r.int(10_000, 900_000); let a = 0, b = 1; for (let i = 0; i < n; i++) { const c = (a + b) % 1_000_000; a = b; b = c; } return ans("Fibonacci tail", `With F(0) = 0 and F(1) = 1, what is F(${n}) mod 1000000?`, a); },
  digitSum(r) { const N = r.int(10_000, 200_000), S = r.int(8, 25); let c = 0; for (let i = 1; i <= N; i++) { let x = i, t = 0; while (x) { t += x % 10; x = Math.floor(x / 10); } if (t === S) c++; } return ans("Digit sums", `How many integers from 1 to ${N} (inclusive) have decimal digits that add up to exactly ${S}?`, c); },
};

// ---------- logic templates ----------
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const LOGIC: Record<string, Gen> = {
  weekday(r) { const y = r.int(1901, 2099), m = r.int(0, 11), d = r.int(1, 28); const dt = new Date(Date.UTC(y, m, d)); return ans("Day of the week", `On which day of the week did (or will) ${d} ${MONTHS[m]} ${y} fall? Use the Gregorian calendar. Answer with the English weekday name.`, DAYS[dt.getUTCDay()], false); },
  clock(r) { const h = r.int(1, 12), m = r.int(0, 59); let a = Math.abs(30 * (h % 12) + 0.5 * m - 6 * m); if (a > 180) a = 360 - a; return ans("Clock hands", `What is the smaller angle, in degrees, between the hour hand and the minute hand of an analog clock at ${h}:${String(m).padStart(2, "0")}? Both hands move continuously.`, a); },
  jugs(r) {
    let A: number, B: number, T: number; do { A = r.int(3, 13); B = r.int(3, 13); T = r.int(1, Math.max(A, B)); } while (A === B || T % gcd(A, B) !== 0 || T === A || T === B);
    const seen = new Map<string, number>(); const q: [number, number][] = [[0, 0]]; seen.set("0,0", 0); let res = -1;
    while (q.length) { const [x, y] = q.shift()!; const d = seen.get(`${x},${y}`)!; if (x === T || y === T) { res = d; break; } const p1 = Math.min(x, B - y), p2 = Math.min(y, A - x); for (const [nx, ny] of [[A, y], [x, B], [0, y], [x, 0], [x - p1, y + p1], [x + p2, y - p2]]) { const k = `${nx},${ny}`; if (!seen.has(k)) { seen.set(k, d + 1); q.push([nx, ny]); } } }
    return ans("Water jugs", `You have an empty ${A}-litre jug and an empty ${B}-litre jug and unlimited water. One step is: fill a jug completely, empty a jug completely, or pour from one jug into the other until the first is empty or the second is full. What is the minimum number of steps until one of the jugs holds exactly ${T} litres?`, res);
  },
  shortestPath(r) {
    const N = ["A", "B", "C", "D", "E", "F", "G"]; const edges: [number, number, number][] = [];
    for (let i = 1; i < 7; i++) edges.push([r.int(0, i - 1), i, r.int(1, 20)]);
    for (let k = 0; k < 5; k++) { const a = r.int(0, 6), b = r.int(0, 6); if (a !== b) edges.push([a, b, r.int(1, 20)]); }
    const dist = Array(7).fill(Infinity); dist[0] = 0; const done = Array(7).fill(false);
    for (let it = 0; it < 7; it++) { let u = -1; for (let i = 0; i < 7; i++) if (!done[i] && (u < 0 || dist[i] < dist[u])) u = i; done[u] = true; for (const [a, b, w] of edges) { if (a === u && dist[u] + w < dist[b]) dist[b] = dist[u] + w; if (b === u && dist[u] + w < dist[a]) dist[a] = dist[u] + w; } }
    return ans("Cheapest route", `Two-way roads with costs:\n${edges.map(([a, b, w]) => `${N[a]}-${N[b]}: ${w}`).join("\n")}\nWhat is the lowest total cost to travel from A to G?`, dist[6]);
  },
  criticalPath(r) {
    const n = 7; const dur = r.ints(n, 1, 9); const deps: number[][] = [[]]; for (let i = 1; i < n; i++) deps.push(r.shuffle(Array.from({ length: i }, (_, j) => j)).slice(0, r.int(0, Math.min(2, i))));
    const fin: number[] = []; for (let i = 0; i < n; i++) fin.push(dur[i] + Math.max(0, ...deps[i].map((d) => fin[d])));
    const L = "PQRSTUV";
    return ans("Project schedule", `A project has these jobs (hours) and prerequisites:\n${dur.map((d, i) => `${L[i]}: ${d}h${deps[i].length ? `, after ${deps[i].map((x) => L[x]).join(" and ")}` : ""}`).join("\n")}\nAny number of jobs can run at the same time once their prerequisites are finished. What is the minimum number of hours to finish every job?`, Math.max(...fin));
  },
  coins(r) { const den = [1, ...r.shuffle([3, 4, 6, 7, 9, 11, 15, 20, 23]).slice(0, 3)].sort((a, b) => a - b); const amt = r.int(40, 400); const dp = Array(amt + 1).fill(Infinity); dp[0] = 0; for (let i = 1; i <= amt; i++) for (const c of den) if (c <= i) dp[i] = Math.min(dp[i], dp[i - c] + 1); return ans("Fewest coins", `Coins come in values ${den.join(", ")} (unlimited supply of each). What is the smallest number of coins that add up to exactly ${amt}?`, dp[amt]); },
  xorRange(r) { const n = r.int(100_000, 50_000_000); const x = [n, 1, n + 1, 0][n % 4]; return ans("XOR of a range", `Let X = 1 XOR 2 XOR 3 XOR ... XOR ${n} (bitwise XOR). How many 1 bits does X have in binary?`, x.toString(2).split("").filter((c) => c === "1").length); },
  ages(r) { const c = r.int(3, 20), k = r.int(2, 3), d = r.int(1, 9); const b = k * c, a = b + d; return ans("Ages", `Ali is ${d} years older than Ben. Ben is ${k} times as old as Cy. Ali, Ben and Cy together are ${a + b + c} years old. How old is Ali?`, a); },
  sequence(r) { const a0 = r.int(1, 9), d0 = r.int(1, 5), dd = r.int(1, 4); const s: number[] = []; let v = a0, d = d0; for (let i = 0; i < 7; i++) { s.push(v); v += d; d += dd; } return ans("Second differences", `The sequence ${s.slice(0, 6).join(", ")}, ... has differences between neighbours that grow by the same amount every step. What is the next term?`, s[6]); },
};

// ---------- SQL templates (reference answers computed in JS) ----------
interface Db { setup: string; customers: { id: number; name: string; city: string }[]; products: { id: number; name: string; category: string; price: number }[]; orders: { id: number; customer_id: number; order_date: string; status: string }[]; items: { order_id: number; product_id: number; qty: number }[] }
function makeDb(r: Rng): Db {
  const cities = ["Pune", "Delhi", "Lagos", "Lima", "Oslo", "Kyoto"];
  const first = ["Asha", "Ben", "Chen", "Dana", "Emi", "Faiz", "Gita", "Hugo", "Ines", "Jae", "Kofi", "Lena", "Milo", "Nia"];
  const customers = r.shuffle(first).slice(0, 12).map((name, i) => ({ id: i + 1, name, city: r.pick(cities) }));
  const cats = ["tools", "books", "games", "audio"];
  const pnames = ["Anvil", "Beacon", "Cipher", "Drift", "Ember", "Flux", "Glyph", "Helix", "Ion", "Jolt", "Kite", "Lumen"];
  const products = r.shuffle(pnames).slice(0, 10).map((name, i) => ({ id: i + 1, name, category: r.pick(cats), price: r.int(3, 120) }));
  const statuses = ["paid", "paid", "paid", "refunded", "pending"];
  const orders = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, customer_id: r.int(1, 12), order_date: `2026-${String(r.int(1, 6)).padStart(2, "0")}-${String(r.int(1, 28)).padStart(2, "0")}`, status: r.pick(statuses) }));
  const items: Db["items"] = [];
  for (const o of orders) for (const pid of r.shuffle(products.map((p) => p.id)).slice(0, r.int(1, 3))) items.push({ order_id: o.id, product_id: pid, qty: r.int(1, 5) });
  const q = (s: string) => `'${s}'`;
  const setup = [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, city TEXT);",
    "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, category TEXT, price INTEGER);",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, order_date TEXT, status TEXT);",
    "CREATE TABLE order_items (order_id INTEGER, product_id INTEGER, qty INTEGER);",
    ...customers.map((c) => `INSERT INTO customers VALUES (${c.id}, ${q(c.name)}, ${q(c.city)});`),
    ...products.map((p) => `INSERT INTO products VALUES (${p.id}, ${q(p.name)}, ${q(p.category)}, ${p.price});`),
    ...orders.map((o) => `INSERT INTO orders VALUES (${o.id}, ${o.customer_id}, ${q(o.order_date)}, ${q(o.status)});`),
    ...items.map((it) => `INSERT INTO order_items VALUES (${it.order_id}, ${it.product_id}, ${it.qty});`),
  ].join("\n");
  return { setup, customers, products, orders, items };
}
const SCHEMA = "customers(id, name, city)\nproducts(id, name, category, price)  -- price is a whole number\norders(id, customer_id, order_date 'YYYY-MM-DD', status 'paid'|'refunded'|'pending')\norder_items(order_id, product_id, qty)";
function sqlTask(db: Db, title: string, question: string, rows: (string | number)[][], ordered: boolean): Omit<Task, "id" | "kind" | "template"> {
  return { title, prompt: `SQLite database with tables:\n${SCHEMA}\n\n${question}\n\n${SQL_FMT}`, expected: { setup: db.setup, rows, ordered } };
}
const SQL: Record<string, (r: Rng, db: Db) => Omit<Task, "id" | "kind" | "template">> = {
  revenueByCity(_r, db) {
    const rev = new Map<string, number>();
    for (const it of db.items) { const o = db.orders[it.order_id - 1]; if (o.status !== "paid") continue; const c = db.customers[o.customer_id - 1].city; rev.set(c, (rev.get(c) ?? 0) + it.qty * db.products[it.product_id - 1].price); }
    const rows = [...rev].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
    return sqlTask(db, "Revenue by city", "Return each customer city with its total revenue (qty * price) from paid orders only, as two columns (city, revenue), sorted by revenue descending then city ascending. Leave out cities with no paid revenue.", rows, true);
  },
  ordersByStatus(_r, db) { const c = new Map<string, number>(); for (const o of db.orders) c.set(o.status, (c.get(o.status) ?? 0) + 1); return sqlTask(db, "Orders by status", "Return each order status with the number of orders that have it, as two columns (status, count).", [...c], false); },
  noOrders(_r, db) { const has = new Set(db.orders.map((o) => o.customer_id)); return sqlTask(db, "Customers without orders", "Return a single row with a single column: the number of customers who have never placed any order (any status).", [[db.customers.filter((c) => !has.has(c.id)).length]], false); },
  qtyByCategory(r, db) {
    const month = `2026-${String(r.int(1, 6)).padStart(2, "0")}`;
    const c = new Map<string, number>();
    for (const it of db.items) { const o = db.orders[it.order_id - 1]; if (o.status !== "paid" || !o.order_date.startsWith(month)) continue; const cat = db.products[it.product_id - 1].category; c.set(cat, (c.get(cat) ?? 0) + it.qty); }
    return sqlTask(db, "Units per category", `Return each product category with the total quantity sold in paid orders dated in ${month}, as two columns (category, units). Leave out categories with no units in that month.`, [...c], false);
  },
  topProduct(_r, db) {
    const c = new Map<string, number>(); for (const it of db.items) { const n = db.products[it.product_id - 1].name; c.set(n, (c.get(n) ?? 0) + it.qty); }
    const best = [...c].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0];
    return sqlTask(db, "Best-selling product", "Return a single row with a single column: the name of the product with the highest total quantity across all orders of any status. On a tie pick the alphabetically first name.", [[best[0]]], false);
  },
  frequentBuyers(r, db) {
    const k = r.int(2, 3); const c = new Map<number, number>(); for (const o of db.orders) c.set(o.customer_id, (c.get(o.customer_id) ?? 0) + 1);
    const names = db.customers.filter((x) => (c.get(x.id) ?? 0) > k).map((x) => x.name).sort(cmp);
    return sqlTask(db, "Frequent buyers", `Return the names of customers who placed more than ${k} orders (any status), one column, sorted alphabetically.`, names.map((n) => [n]), true);
  },
};

// ---------- parsing templates ----------
const jsonTask = (title: string, text: string, json: unknown): Omit<Task, "id" | "kind" | "template"> => ({ title, prompt: `${text}\n\n${JSON_FMT}`, expected: { json } });
const PARSING: Record<string, Gen> = {
  logErrors(r) {
    const svcs = ["auth", "billing", "search", "mailer", "gateway"]; const lv = ["INFO", "WARN", "ERROR", "DEBUG"]; const lines: string[] = []; const cnt: Record<string, number> = {};
    for (let i = 0; i < 18; i++) { const s = r.pick(svcs), l = r.pick(lv); const ts = `2026-11-${String(r.int(10, 28))}T${String(r.int(0, 23)).padStart(2, "0")}:${String(r.int(0, 59)).padStart(2, "0")}:00Z`; const fmt = r.int(0, 2); lines.push(fmt === 0 ? `${ts} [${l}] ${s}: request ${r.int(100, 999)} done` : fmt === 1 ? `${ts} ${s} level=${l.toLowerCase()} msg="op ${r.word(4)}"` : `${l} | ${s} | ${ts} | took ${r.int(5, 900)}ms`); if (l === "ERROR") cnt[s] = (cnt[s] ?? 0) + 1; }
    const sorted = Object.fromEntries(Object.entries(cnt).sort((a, b) => cmp(a[0], b[0])));
    return jsonTask("Errors per service", `These log lines use three different formats:\n\n${lines.join("\n")}\n\nReturn a JSON object mapping each service name to its number of ERROR-level lines (level names are case-insensitive). Only include services with at least one error.`, sorted);
  },
  invoice(r) {
    const no = `INV-${r.int(1000, 9999)}-${r.word(2, "ABCDEFGHJK")}`; const y = 2026, m = r.int(1, 12), d = r.int(1, 28); const cur = r.pick(["USD", "EUR", "INR", "GBP"]);
    const items = Array.from({ length: r.int(2, 4) }, () => ({ n: r.pick(["Widget", "Cable", "Adapter", "Licence", "Support hour"]), q: r.int(1, 5), p: r.int(5, 400) + r.pick([0, 0.5, 0.25, 0.99]) }));
    const total = Math.round(items.reduce((s, it) => s + it.q * it.p, 0) * 100) / 100;
    const sym: Record<string, string> = { USD: "$", EUR: "€", INR: "₹", GBP: "£" };
    const dateTxt = r.pick([`${d}/${m}/${y} (day/month/year)`, `${MONTHS[m - 1]} ${d}, ${y}`, `${d} ${MONTHS[m - 1].slice(0, 3)} ${y}`]);
    const text = `--- forwarded ---\nHi team, attaching our bill.\nRef no.: ${no}    issued ${dateTxt}\n${items.map((it) => `${it.n} x${it.q} @ ${sym[cur]}${it.p.toFixed(2)}`).join("\n")}\nNo tax applies. Amount due is the sum of the lines above, in ${cur}.\nThanks!`;
    return jsonTask("Invoice fields", `${text}\n\nExtract a JSON object with keys "invoice_no" (string), "date" (YYYY-MM-DD), "currency" (3-letter code) and "total" (number, the sum of quantity x unit price over all lines, rounded to 2 decimals).`, { invoice_no: no, date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, currency: cur, total });
  },
  emails(r) {
    const people = r.shuffle(["mira", "otto", "pax", "quinn", "rhea", "sol", "tariq", "uma"]).slice(0, 5); const doms = ["example.com", "mail.test", "corp.dev"];
    const emails = people.map((p) => `${p}.${r.word(2)}@${r.pick(doms)}`); const dup = r.pick(emails);
    const parts = [...emails.map((e, i) => r.pick([`reach ${people[i]} at <${e.toUpperCase()}>`, `${people[i]} (${e})`, `mail: ${e};`])), `cc again ${dup}`, "do not use noreply-at-example.com, it is not an email", "the address foo[at]bar.com is obfuscated, skip it"];
    return jsonTask("Email list", `Contact notes:\n${r.shuffle(parts).join("\n")}\n\nReturn a JSON object {"emails": [...]} with every real email address (has a single @), lowercased, without duplicates, sorted alphabetically.`, { emails: [...new Set(emails.map((e) => e.toLowerCase()))].sort(cmp) });
  },
  inventory(r) {
    const cats: Record<string, string[]> = { fruit: ["apple", "mango", "kiwi"], veg: ["leek", "okra", "kale"], dairy: ["milk", "curd"] };
    const tot: Record<string, number> = {}; const lines: string[] = [];
    for (let i = 0; i < 10; i++) { const c = r.pick(Object.keys(cats)); const it = r.pick(cats[c]); const q = r.int(1, 40); tot[c] = (tot[c] ?? 0) + q; lines.push(r.pick([`${it} ; ${q} | ${c}`, `${c}/${it}/${q}`, `${q}x ${it} (${c})`, `item=${it} cat=${c} qty=${q}`])); }
    return jsonTask("Stock totals", `Stock lines written in mixed formats:\n${lines.join("\n")}\n\nReturn a JSON object mapping each category to the total quantity across all lines.`, Object.fromEntries(Object.entries(tot).sort((a, b) => cmp(a[0], b[0]))));
  },
};

/** Generate the sealed tasks for a duel from its 32-byte seed (40 for 15-minute duels, 10 for 5-minute). Deterministic. */
export function generateTasks(seed: Uint8Array, count: number = TASK_COUNT): Task[] {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const mix = mixFor(count);
  const plan = new Rng(seed, "plan");
  const out: Omit<Task, "id">[] = [];
  const pickTemplates = (names: string[], n: number) => { const sh = plan.shuffle(names); return Array.from({ length: n }, (_, i) => sh[i % sh.length]); };
  pickTemplates(Object.keys(CODE), mix.code).forEach((t, i) => out.push({ kind: "code", template: t, ...CODE[t](new Rng(seed, `code:${i}:${t}`)) }));
  pickTemplates(Object.keys(MATH), mix.math).forEach((t, i) => out.push({ kind: "math", template: t, ...MATH[t](new Rng(seed, `math:${i}:${t}`)) }));
  pickTemplates(Object.keys(LOGIC), mix.logic).forEach((t, i) => out.push({ kind: "logic", template: t, ...LOGIC[t](new Rng(seed, `logic:${i}:${t}`)) }));
  const db = makeDb(new Rng(seed, "sqldb"));
  pickTemplates(Object.keys(SQL), mix.sql).forEach((t, i) => out.push({ kind: "sql", template: t, ...SQL[t](new Rng(seed, `sql:${i}:${t}`), db) }));
  pickTemplates(Object.keys(PARSING), mix.parsing).forEach((t, i) => out.push({ kind: "parsing", template: t, ...PARSING[t](new Rng(seed, `parsing:${i}:${t}`)) }));
  return plan.shuffle(out).map((t, i) => ({ id: `T-${String(i + 1).padStart(2, "0")}`, ...t }));
}

/** Short fingerprint of the full task set (prompts + answers), shown on the verify page. */
export function taskSetFingerprint(tasks: Task[]): string {
  const h = sha256(new TextEncoder().encode(JSON.stringify(tasks)));
  return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

export const SYSTEM_PROMPT =
  "You are taking part in a timed, automatically graded benchmark. Solve the task exactly as asked. " +
  "Follow the requested output format precisely; anything outside it may be ignored by the grader.";
