import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useLive, type PortfolioRow } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { amt, sol, tok } from "../lib/format";
import { PhaseBadge } from "../components/fight";
import { InviteBox } from "../components/referral";

export function Portfolio() {
  const wallet = useWallet();
  const modal = useWalletModal();
  const cfg = useConfig();
  const { data } = useLive<PortfolioRow[]>(wallet.publicKey ? `/portfolio/${wallet.publicKey.toBase58()}` : null, [wallet.publicKey?.toBase58()]);
  if (!wallet.publicKey) return (
    <div className="wrap"><div className="pagehead"><h1>My bets</h1></div>
      <div className="empty"><b>Connect your wallet</b><button className="cb" onClick={() => modal.setVisible(true)}>Connect to see your bets and payouts</button></div></div>
  );
  const rows = data ?? [];
  const staked = rows.reduce((s, r) => s + (r.market.currency === "token" ? 0 : r.stake), 0); // SOL duels only
  const settled = rows.filter((r) => r.pnl !== null);
  const pnl = settled.reduce((s, r) => s + (r.market.phase === "settled" && r.market.currency !== "token" ? r.pnl ?? 0 : 0), 0);
  const open = rows.filter((r) => r.market.phase === "open" || r.market.phase === "grading");
  return (
    <div className="wrap">
      <div className="pagehead"><h1>My bets</h1><p>Payouts and refunds are sent to your wallet automatically from the pool wallet within seconds of each result.</p></div>
      <section className="strip">
        <div><b>{rows.length}</b><span>duels bet on</span></div>
        <div><b>{sol(staked, 2)} SOL</b><span>total staked</span></div>
        <div><b className={pnl > 0 ? "cb" : pnl < 0 ? "" : ""} style={pnl < 0 ? { color: "var(--red)" } : undefined}>{pnl > 0 ? "+" : ""}{sol(pnl, 3)} SOL</b><span>profit / loss (settled)</span></div>
        <div><b>{open.length}</b><span>open or grading</span></div>
      </section>
      <InviteBox me={wallet.publicKey.toBase58()} />
      <div className="box section scroll-x">
        {!data ? <div className="loading">Loading…</div> : rows.length === 0 ? <p className="mut">No bets yet. <Link to="/" className="cb">Go to the fight card</Link></p> : (
          <table className="tbl">
            <thead><tr><th>Duel</th><th>Status</th><th className="r">Your stake</th><th className="r">Payout</th><th className="r">P/L</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.market.id}>
                  <td><Link to={`/duel/${r.market.id}`}><span className="nm">{r.market.a.name}</span> <span className="mut">vs</span> <span className="nm">{r.market.b.name}</span></Link></td>
                  <td><PhaseBadge m={r.market} /></td>
                  <td className="r mono">{r.amountA > 0 && <span className="ca">{r.market.currency === "token" ? tok(r.amountA) : sol(r.amountA, 3)} A</span>}{r.amountA > 0 && r.amountB > 0 && " · "}{r.amountB > 0 && <span className="cb">{r.market.currency === "token" ? tok(r.amountB) : sol(r.amountB, 3)} B</span>}</td>
                  <td className="r mono">{r.payout === null ? (r.market.phase === "open" ? `≈ ${amt(r.market, r.amountA ? r.potentialA : r.potentialB, 3)}` : "…") : amt(r.market, r.payout, 3)}</td>
                  <td className="r mono" style={{ color: r.pnl === null ? undefined : r.pnl > 0 ? "var(--b)" : r.pnl < 0 ? "var(--red)" : "var(--mut)" }}>{r.pnl === null ? "—" : r.market.currency === "token" ? (r.market.phase === "settled" ? (r.pnl < 0 ? `${tok(-r.pnl)} burned` : "tokens back") : "—") : `${r.pnl > 0 ? "+" : ""}${sol(r.pnl, 3)}`}</td>
                  <td className="r">
                    {r.claimSig && cfg ? <a href={explorer(cfg.cluster, "tx", r.claimSig)} target="_blank" rel="noreferrer" className="mut">paid ↗</a>
                      : r.payout !== null && r.payout > 0 && !r.claimed ? <span className="mut">sending…</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
