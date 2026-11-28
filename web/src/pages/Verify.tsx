import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { get, type MarketDetail, type TaskRow } from "../lib/api";
import { connection, explorer } from "../lib/chain";
import { commitment, decideWinner, fromHex, parseOpenMemo, parseResultMemo, toHex, type OpenProof, type ResultProof } from "@shared/protocol.ts";
import { useConfig } from "../lib/ctx";
import { dateLocal } from "../lib/format";
import { generateTasks, taskSetFingerprint, type Task } from "@shared/tasks.ts";

type St = "ok" | "no" | "wait";
interface Proof<T> { memo: T; signer: string; blockTime: number | null; sig: string }

/** Read a memo transaction from Solana: its text, who signed it and when it landed. */
async function readMemo<T>(sig: string, parse: (s: string) => T | null): Promise<Proof<T> | null> {
  const tx = await connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx || tx.meta?.err) return null;
  const signer = tx.transaction.message.accountKeys.find((k) => k.signer)?.pubkey.toBase58() ?? "";
  for (const ix of tx.transaction.message.instructions as any[]) {
    if (ix.program !== "spl-memo" || typeof ix.parsed !== "string") continue;
    const memo = parse(ix.parsed);
    if (memo) return { memo, signer, blockTime: tx.blockTime ?? null, sig };
  }
  return null;
}
function Check({ st, title, children }: { st: St; title: string; children?: React.ReactNode }) {
  return (
    <div className="check">
      <span className={`ic ${st}`}>{st === "ok" ? "✓" : st === "no" ? "✕" : "…"}</span>
      <div><b>{title}</b><div className="mut" style={{ fontSize: 14, marginTop: 4, lineHeight: 1.5 }}>{children}</div></div>
    </div>
  );
}
function expectedText(t: Task) {
  const e = t.expected as any;
  if (t.kind === "code") return `${e.tests.length} hidden tests, e.g. solve(${e.tests[0].args.map((x: unknown) => JSON.stringify(x)).join(", ")}) → ${JSON.stringify(e.tests[0].out)}`;
  if (t.kind === "sql") return `expected rows: ${JSON.stringify(e.rows)}`;
  if (t.kind === "parsing") return `expected JSON: ${JSON.stringify(e.json)}`;
  return `answer: ${e.answer}`;
}

export function Verify() {
  const { id } = useParams();
  const [d, setD] = useState<MarketDetail | null>(null);
  const cfg = useConfig();
  const [seal, setSeal] = useState<Proof<OpenProof> | null>(null);
  const [result, setResult] = useState<Proof<ResultProof> | null>(null);
  const [graded, setGraded] = useState<TaskRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!cfg) return;
    get<MarketDetail>(`/markets/${id}`).then(async (x) => {
      setD(x);
      get<{ tasks: TaskRow[] }>(`/markets/${id}/tasks`).then((t) => setGraded(t.tasks)).catch(() => {});
      try {
        if (!x.createSig) throw new Error("the seal transaction of this duel is unknown");
        const s = await readMemo(x.createSig, parseOpenMemo);
        if (!s) throw new Error("seal memo not found in its transaction");
        setSeal(s);
        if (x.settleSig) setResult(await readMemo(x.settleSig, parseResultMemo));
      } catch (e) { setErr(`Could not read the duel from Solana: ${(e as Error).message}`); }
    }).catch((e) => setErr(e.message));
  }, [id, cfg]);

  const seed = result?.memo.seed ?? d?.market.seed ?? null;
  const salt = result?.memo.salt ?? d?.market.salt ?? null;
  const recomputed = useMemo(() => (seed && salt ? toHex(commitment(fromHex(seed), fromHex(salt))) : null), [seed, salt]);
  const tasks = useMemo(() => (seed && d ? generateTasks(fromHex(seed), d.market.taskCount) : null), [seed, d]);
  if (err && !d) return <div className="wrap loading">{err}</div>;
  if (!d || !cfg) return <div className="wrap loading">Loading…</div>;
  const m = d.market;
  const sealOk: St = !seal ? (err ? "no" : "wait") : seal.signer === cfg.pool && seal.memo.id === m.id && seal.memo.modelA === m.a.key && seal.memo.modelB === m.b.key && seal.memo.lockTs === m.lockTs && (seal.blockTime ?? Infinity) < m.lockTs ? "ok" : "no";
  const commitOk: St = seal && recomputed ? (recomputed === seal.memo.commitment ? "ok" : "no") : "wait";
  const passA = graded?.filter((t) => t.a?.passed).length, passB = graded?.filter((t) => t.b?.passed).length;
  const r = result?.memo;
  const scoreOk: St = !r || !graded ? "wait" : passA === r.scoreA && passB === r.scoreB ? "ok" : "no";
  const winnerOk: St = !r ? "wait" : r.status === 2 ? "ok" : r.winner === decideWinner(r.scoreA, r.scoreB, r.timeA, r.timeB) && r.winner === m.winner ? "ok" : "no";
  const sameTasks: St = !tasks || !graded ? "wait" : tasks.every((t, i) => graded[i]?.prompt === t.prompt) ? "ok" : "no";
  const tx = (sig: string) => <a className="cb" href={explorer(cfg.cluster, "tx", sig)} target="_blank" rel="noreferrer">view on Solana</a>;
  return (
    <div className="wrap">
      <Link to={`/duel/${m.id}`} className="back">← Duel #{String(m.id).padStart(4, "0")}</Link>
      <div className="pagehead"><h1>Verify duel #{String(m.id).padStart(4, "0")}</h1><p>{m.a.name} vs {m.b.name}. These checks run in your browser on memos read straight from Solana, signed by the pool wallet; nothing here trusts our server's word.</p></div>
      <div className="box section">
        <Check st={sealOk} title="The seal was written to Solana by the pool wallet before betting closed">
          {seal ? <>Signed by <span className="hash">{seal.signer}</span>{seal.blockTime ? <> at {dateLocal(seal.blockTime)}</> : null} (betting closed {dateLocal(m.lockTs)}) · {tx(seal.sig)}</> : err ?? "Reading…"}
        </Check>
        <Check st={seed ? "ok" : "wait"} title="Seed and salt revealed">
          {seed ? <><span className="hash">seed {seed}</span><br /><span className="hash">salt {salt}</span></> : "They stay secret until betting locks."}
        </Check>
        <Check st={commitOk} title="sha256(&quot;blindbench:v1&quot; + seed + salt) equals the sealed commitment">
          <span className="hash">sealed {seal?.memo.commitment ?? "…"}</span><br /><span className="hash">computed {recomputed ?? "…"}</span>
        </Check>
        <Check st={sameTasks} title={`The ${m.taskCount} tasks were generated from that seed (re-generated here, in your browser)`}>
          {tasks && <>Task set fingerprint <span className="hash">{taskSetFingerprint(tasks)}</span></>}
        </Check>
        <Check st={scoreOk} title="Published grading adds up to the result written on Solana">
          {r ? <>on Solana {r.scoreA} – {r.scoreB} (answer time {(r.timeA / 1000).toFixed(1)}s / {(r.timeB / 1000).toFixed(1)}s); published passes {passA ?? "…"} – {passB ?? "…"} · {tx(result!.sig)}</> : "Available after settlement."}
        </Check>
        <Check st={winnerOk} title="The winner follows the rule: more tasks, then faster total time, else everyone refunded">
          {r ? (r.status === 2 ? "Refunded: every stake went back, no fee." : <>Winner: {r.winner === 1 ? m.a.name : m.b.name}</>) : "Available after settlement."}
        </Check>
      </div>
      {tasks && (
        <div className="box section">
          <h3>Regenerated tasks and correct answers</h3>
          <p className="s">Generated locally from the revealed seed with the open-source generator (shared/tasks.ts, version v1).</p>
          {tasks.map((t) => (
            <details className="task" key={t.id}>
              <summary style={{ gridTemplateColumns: "64px 70px 1fr" }}><span className="mono">{t.id}</span><span className="kind">{t.kind}</span><span>{t.title}</span></summary>
              <pre>{t.prompt}</pre>
              <pre>{expectedText(t)}</pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
