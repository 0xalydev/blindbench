import { useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useLive, type LeaderRow } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { short, sol } from "../lib/format";

export function Leaderboard() {
  const [days, setDays] = useState<number | null>(7);
  const cfg = useConfig();
  const me = useWallet().publicKey?.toBase58();
  const { data } = useLive<LeaderRow[]>(`/leaderboard${days ? `?days=${days}` : ""}`, [days]);
  return (
    <div className="wrap">
      <div className="pagehead"><h1>Leaderboard</h1><p>Wallets ranked by profit on finished duels. Refunded duels count as zero.</p></div>
      <div className="tabs">{([[1, "24 hours"], [7, "7 days"], [30, "30 days"], [null, "All time"]] as const).map(([d, l]) => <button key={String(d)} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{l}</button>)}</div>
      <div className="box section scroll-x">
        {!data ? <div className="loading">Loading…</div> : data.length === 0 ? <p className="mut">No finished bets in this period yet.</p> : (
          <table className="tbl">
            <thead><tr><th>#</th><th>Wallet</th><th className="r">Profit</th><th className="r">Volume</th><th className="r">Bets</th><th className="r">Won / lost</th></tr></thead>
            <tbody>
              {data.map((r, i) => (
                <tr key={r.user} style={r.user === me ? { background: "var(--panel-2)" } : undefined}>
                  <td className="mono mut">{i + 1}</td>
                  <td className="mono"><a href={cfg ? explorer(cfg.cluster, "address", r.user) : undefined} target="_blank" rel="noreferrer">{short(r.user, 6)}</a>{r.user === me && <span className="cb"> · you</span>}</td>
                  <td className="r mono" style={{ color: r.pnl > 0 ? "var(--b)" : r.pnl < 0 ? "var(--red)" : undefined }}>{r.pnl > 0 ? "+" : ""}{sol(r.pnl, 3)} SOL</td>
                  <td className="r mono">{sol(r.volume, 2)} SOL</td>
                  <td className="r mono">{r.bets}</td>
                  <td className="r mono">{r.wins} / {r.losses}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
