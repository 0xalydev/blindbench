// Per-duel social data, like Polymarket's market page: Top Holders, holders-only Comments, and the
// series strip that jumps between the previous and next windows of the same lane.
import { db, now, type MarketRow } from "./db.ts";
import { laneByMinutes, modelByKey } from "./env.ts";
import { announce } from "./bus.ts";
import { STATUS } from "../shared/protocol.ts";
import { commentMessage, isPubkey, verifyWalletSig } from "./sig.ts";

export const COMMENT_MAX = 500;
const COMMENT_GAP_SEC = 15;

export function holders(marketId: number, limit = 20) {
  const side = (col: "amount_a" | "amount_b") =>
    db.prepare(`SELECT user, ${col} AS amount FROM positions WHERE market_id = ? AND ${col} > 0 ORDER BY ${col} DESC LIMIT ?`).all(marketId, limit) as { user: string; amount: number }[];
  return { a: side("amount_a"), b: side("amount_b") };
}

export function comments(marketId: number, limit = 200) {
  const rows = db.prepare(`SELECT c.id, c.user, c.body, c.ts, p.amount_a AS a, p.amount_b AS b FROM comments c
    LEFT JOIN positions p ON p.market_id = c.market_id AND p.user = c.user
    WHERE c.market_id = ? AND c.hidden = 0 ORDER BY c.ts DESC, c.id DESC LIMIT ?`).all(marketId, limit) as { id: number; user: string; body: string; ts: number; a: number | null; b: number | null }[];
  return rows.map((r) => ({ id: r.id, user: r.user, body: r.body, ts: r.ts, holdA: r.a ?? 0, holdB: r.b ?? 0 }));
}

export const commentCount = (marketId: number) => (db.prepare("SELECT COUNT(*) AS n FROM comments WHERE market_id = ? AND hidden = 0").get(marketId) as { n: number }).n;

export function postComment(marketId: number, b: { user?: unknown; body?: unknown; ts?: unknown; signature?: unknown }): { ok: true; id: number } | { error: string; status?: number } {
  const { user, ts, signature } = b;
  const body = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").trim() : "";
  if (!isPubkey(user)) return { error: "bad wallet address" };
  if (!body) return { error: "write something first" };
  if (body.length > COMMENT_MAX) return { error: `keep it under ${COMMENT_MAX} characters` };
  if (typeof ts !== "number" || Math.abs(now() - ts) > 300) return { error: "signature expired, try again" };
  if (typeof signature !== "string" || !verifyWalletSig(user, commentMessage(marketId, ts, body), signature)) return { error: "signature does not match the wallet" };
  const pos = db.prepare("SELECT amount_a + amount_b AS s FROM positions WHERE market_id = ? AND user = ?").get(marketId, user) as { s: number } | undefined;
  if (!pos || pos.s <= 0) return { error: "only wallets holding a position in this duel can comment", status: 403 };
  const last = db.prepare("SELECT MAX(ts) AS t FROM comments WHERE user = ?").get(user) as { t: number | null };
  if (last.t && now() - last.t < COMMENT_GAP_SEC) return { error: "one comment every 15 seconds", status: 429 };
  try {
    const id = Number(db.prepare("INSERT INTO comments (market_id, user, body, ts, sig) VALUES (?, ?, ?, ?, ?)").run(marketId, user, body, now(), signature).lastInsertRowid);
    announce("comments", marketId);
    return { ok: true, id };
  } catch { return { error: "this comment was already posted" }; }
}

export const hideComment = (id: number, hidden = true) => db.prepare("UPDATE comments SET hidden = ? WHERE id = ?").run(hidden ? 1 : 0, id).changes > 0;

/** Windows of the same lane around this duel: up to 5 earlier, this one, up to 2 later. */
export function series(m: MarketRow) {
  const lane = m.lane ?? laneByMinutes(m.duration)?.key ?? null;
  const cond = "onchain = 1 AND (lane = ? OR (lane IS NULL AND duration = ?))";
  const before = db.prepare(`SELECT * FROM markets WHERE ${cond} AND lock_ts < ? ORDER BY lock_ts DESC LIMIT 5`).all(lane, m.duration, m.lock_ts) as MarketRow[];
  const after = db.prepare(`SELECT * FROM markets WHERE ${cond} AND lock_ts > ? ORDER BY lock_ts ASC LIMIT 2`).all(lane, m.duration, m.lock_ts) as MarketRow[];
  const t = now();
  const row = (x: MarketRow) => ({
    id: x.id, lockTs: x.lock_ts, endsTs: x.lock_ts + x.duration * 60,
    phase: x.status === STATUS.SETTLED ? "settled" : x.status === STATUS.VOIDED ? "void" : t >= x.lock_ts ? "grading" : "open",
    winner: x.status === STATUS.SETTLED ? (x.winner === 1 ? modelByKey(x.model_a)?.name ?? x.model_a : modelByKey(x.model_b)?.name ?? x.model_b) : null,
  });
  return { lane, items: [...before.reverse(), m, ...after].map(row), current: m.id };
}
