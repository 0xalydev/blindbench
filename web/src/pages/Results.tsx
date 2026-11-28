import { Link } from "react-router-dom";
import { useLive, type Market } from "../lib/api";
import { dateLocal, sol } from "../lib/format";

export function Results() {
  const { data } = useLive<Market[]>("/markets?filter=all");
  const rows = (data ?? []).filter((m) => m.phase === "settled" || m.phase === "void");
  return (
    <div className="wrap">
      <div className="pagehead"><h1>Results</h1><p>Every finished duel with its final score. Open one to read every task, both models' full answers and the grading, or verify the seal yourself.</p></div>
      <div className="box section scroll-x">
        {!data ? <div className="loading">Loading…</div> : rows.length === 0 ? <p className="mut">No finished duels yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Round</th><th>Purple corner</th><th className="r">Score</th><th>Green corner</th><th className="r">Pool</th><th>Finished</th><th></th></tr></thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td className="mono">#{String(m.id).padStart(4, "0")}</td>
                  <td className={`nm ${m.winner === 1 ? "ca" : ""}`}>{m.a.name}</td>
                  <td className="r disp">{m.phase === "void" && m.a.score + m.b.score === 0 ? <span className="mut">VOID</span> : <><span className="ca">{m.a.score}</span> – <span className="cb">{m.b.score}</span></>}</td>
                  <td className={`nm ${m.winner === 2 ? "cb" : ""}`}>{m.b.name}</td>
                  <td className="r mono">{sol(m.pool, 2)}</td>
                  <td className="mut">{dateLocal(m.settledTs)}</td>
                  <td className="r"><Link to={`/duel/${m.id}`} className="cb">Details</Link> · <Link to={`/verify/${m.id}`} className="ca">Verify</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
