import { useState } from "react";
import { Link } from "react-router-dom";
import { useLive, type Record_ } from "../lib/api";
import { pct } from "../lib/format";

const KINDS = ["code", "math", "logic", "sql", "parsing"];
export function Records() {
  const [days, setDays] = useState<number | null>(30);
  const [all, setAll] = useState(false);
  const qs = [days ? `days=${days}` : "", all ? "all=1" : ""].filter(Boolean).join("&");
  const { data } = useLive<Record_[]>(`/records${qs ? `?${qs}` : ""}`, [days, all]);
  return (
    <div className="wrap">
      <div className="pagehead"><h1>Fight records</h1><p>Every model's record from graded duels. Pass rates count each task type separately, so you can see who is strong at code and who is strong at maths before you bet.</p></div>
      <div className="tabs">{([[7, "7 days"], [30, "30 days"], [null, "All time"]] as const).map(([d, l]) => <button key={String(d)} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{l}</button>)}<button className={all ? "on" : ""} onClick={() => setAll((a) => !a)}>{all ? "Showing every model" : "Show every model"}</button></div>
      <div className="box section scroll-x">
        {!data ? <div className="loading">Loading…</div> : data.length === 0 ? <p className="mut">No graded duels in this period yet. <Link to="/docs/models" className="cb">See every model →</Link></p> : (
          <table className="tbl">
            <thead><tr><th>#</th><th>Model</th><th className="r">Duels</th><th className="r">W-L-D</th><th className="r">Win rate</th><th className="r">Solved</th>{KINDS.map((k) => <th key={k} className="r">{k}</th>)}<th className="r">Avg time</th><th>Last 5</th></tr></thead>
            <tbody>
              {data.map((r, i) => (
                <tr key={r.key}>
                  <td className="mono mut">{i + 1}</td>
                  <td><Link to={`/model/${r.key}`} className="nm mlink">{r.name}</Link><div className="mut" style={{ fontSize: 12 }}>{r.org}</div></td>
                  <td className="r mono">{r.duels}</td>
                  <td className="r mono">{r.wins}-{r.losses}-{r.draws}</td>
                  <td className="r mono">{pct(r.winRate)}</td>
                  <td className="r mono">{pct(r.solvedRate)}</td>
                  {KINDS.map((k) => <td key={k} className="r mono">{pct(r.passRate[k])}</td>)}
                  <td className="r mono">{r.avgLatencyMs === null ? "—" : `${(r.avgLatencyMs / 1000).toFixed(1)}s`}</td>
                  <td className="wl">{r.last.length ? r.last.map((x, j) => <span key={j} className={x}>{x}</span>) : <span className="mut">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
