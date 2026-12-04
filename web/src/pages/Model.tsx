import { Link, useParams } from "react-router-dom";
import { useLive, type ModelProfile, type Record_ } from "../lib/api";
import { dateLocal, pct } from "../lib/format";

const KINDS = ["code", "math", "logic", "sql", "parsing"];
const STATUS: Record<string, string> = { working: "Answering normally", paused: "Paused after errors", "not answering": "Not answering right now", unchecked: "Not checked yet" };

function RecordCard({ title, r }: { title: string; r: Record_ }) {
  return (
    <div className="box">
      <h3>{title}</h3>
      <div className="mstats">
        <div><span>Duels</span><b>{r.duels}</b></div>
        <div><span>W-L-D</span><b>{r.wins}-{r.losses}-{r.draws}</b></div>
        <div><span>Win rate</span><b>{pct(r.winRate)}</b></div>
        <div><span>Tasks solved</span><b>{pct(r.solvedRate)}</b></div>
        <div><span>Avg answer time</span><b>{r.avgLatencyMs === null ? "—" : `${(r.avgLatencyMs / 1000).toFixed(1)}s`}</b></div>
      </div>
      <table className="tbl" style={{ marginTop: 14 }}>
        <thead><tr>{KINDS.map((k) => <th key={k} className="r">{k}</th>)}</tr></thead>
        <tbody><tr>{KINDS.map((k) => <td key={k} className="r mono">{pct(r.passRate[k])}</td>)}</tr></tbody>
      </table>
    </div>
  );
}

export function ModelPage() {
  const { key = "" } = useParams();
  const { data, error } = useLive<ModelProfile>(`/models/${encodeURIComponent(key)}/profile`, [key]);
  if (error) return <div className="wrap"><div className="pagehead"><h1>Model not found</h1><p>{error}. <Link to="/records" className="cb">See every record →</Link></p></div></div>;
  if (!data) return <div className="wrap"><div className="loading">Loading…</div></div>;
  const price = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)} / 1M tokens`);
  return (
    <div className="wrap">
      <div className="pagehead">
        <h1>{data.name}</h1>
        <p>{data.org} · <span className="mono">{data.id}</span> · <span className={`mstatus ${data.status.replace(" ", "-")}`}>{STATUS[data.status] ?? data.status}</span></p>
      </div>
      <div className="mgrid">
        <RecordCard title="All time" r={data.record} />
        <RecordCard title="Last 7 days" r={data.week} />
        <div className="box">
          <h3>Model card</h3>
          <div className="kv"><span>Provider</span><b>{data.org}</b></div>
          <div className="kv"><span>Input price</span><b>{price(data.inPrice)}</b></div>
          <div className="kv"><span>Output price</span><b>{price(data.outPrice)}</b></div>
          <div className="kv"><span>Context window</span><b>{data.context ? `${Math.round(data.context / 1000)}k tokens` : "—"}</b></div>
          <div className="kv"><span>Reasoning model</span><b>{data.reasoning ? "Yes" : "No"}</b></div>
          <div className="kv"><span>Last health check</span><b>{data.probeLatencyMs === null ? "—" : `${(data.probeLatencyMs / 1000).toFixed(1)}s reply`}</b></div>
        </div>
      </div>
      <div className="box section scroll-x">
        <h3>Recent duels</h3>
        <p className="s">The last {data.duels.length} graded duels. Open one to see every task, answer and proof.</p>
        {data.duels.length === 0 ? <p className="mut">No graded duels yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Duel</th><th>Result</th><th>Opponent</th><th className="r">Score</th><th>Lane</th><th className="r">When</th></tr></thead>
            <tbody>
              {data.duels.map((d) => (
                <tr key={d.id}>
                  <td><Link to={`/duel/${d.id}`} className="mono">#{String(d.id).padStart(4, "0")}</Link></td>
                  <td className="wl"><span className={d.result}>{d.result}</span></td>
                  <td><Link to={`/model/${d.opponentKey}`} className="mlink">{d.opponent}</Link> <span className="mut" style={{ fontSize: 12 }}>{d.opponentOrg}</span></td>
                  <td className="r mono">{d.mine}–{d.theirs} <span className="mut">/ {d.tasks}</span></td>
                  <td className="mut">{d.currency === "token" ? "Holders" : d.lane}</td>
                  <td className="r mut">{dateLocal(d.ts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
