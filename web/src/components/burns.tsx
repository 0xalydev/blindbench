import { useLive } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { ago, tok, TOKEN_LABEL } from "../lib/format";
import { Link } from "react-router-dom";

interface Burns { total: number; duels: number; items: { id: number; a: string; b: string; amount: number; sig: string; ts: number }[] }

/** Burn tracker: every $BLINDBENCH burned by holder duels, with the transaction of each burn. */
export function BurnTracker() {
  const cfg = useConfig();
  const { data } = useLive<Burns>(cfg?.token ? "/burns" : null);
  if (!cfg?.token || !data) return null;
  return (
    <section className="box section burnbox">
      <div className="burnhead">
        <div><span className="mut">Burned by holder duels</span><b>{tok(data.total)} {TOKEN_LABEL}</b><span className="mut">{data.duels} burn{data.duels === 1 ? "" : "s"} so far · <Link to="/docs/holder-duels" className="cb">how burns work</Link></span></div>
      </div>
      {data.items.length === 0 ? <p className="mut" style={{ fontSize: 14, margin: 0 }}>No burns yet. The losing side of every settled holder duel is burned here.</p> : (
        <ul className="burnlist">
          {data.items.slice(0, 6).map((b) => (
            <li key={b.sig}>
              <Link to={`/duel/${b.id}`}><span className="mono">#{String(b.id).padStart(4, "0")}</span> {b.a} vs {b.b}</Link>
              <span className="mono">{tok(b.amount)} burned</span>
              <span className="mut">{ago(b.ts)}</span>
              <a href={explorer(cfg.cluster, "tx", b.sig)} target="_blank" rel="noreferrer" className="cb">tx ↗</a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
