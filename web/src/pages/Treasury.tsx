import { useLive, useNow } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { countdown, dateLocal, sol, tok, TOKEN_LABEL } from "../lib/format";

interface WalletView { address: string; balance: number | null; received: number }
interface Cycle { id: number; ts: number; claimed: number; treasury: number; llm: number; buyback: number; sendSig: string; buyStatus: string; buyLamports: number; buySig: string | null; bought: number; burnSig: string | null }
interface TreasuryView {
  enabled: boolean; intervalSec: number; nextTs: number; bps: { treasury: number; llm: number; buyback: number };
  claimWallet: string | null; pending: number;
  wallets: { treasury: WalletView; llm: WalletView; buyback: WalletView & { spent: number; bought: number; burned: number } };
  totals: { claimed: number; splits: number }; cycles: Cycle[];
}

function Addr({ a, cluster }: { a: string; cluster: string }) {
  if (!a) return <span className="mut">not set</span>;
  return <a className="mono tsaddr" href={explorer(cluster, "address", a)} target="_blank" rel="noreferrer">{a}</a>;
}
function Tx({ sig, cluster, label = "tx" }: { sig: string | null; cluster: string; label?: string }) {
  return sig ? <a href={explorer(cluster, "tx", sig)} target="_blank" rel="noreferrer" className="cb">{label} ↗</a> : <span className="mut">…</span>;
}

/** Where the creator fees go: every 5 minutes 50% treasury, 30% LLM costs, 20% buyback + burn. */
export function Treasury() {
  const cfg = useConfig();
  const now = useNow();
  const { data } = useLive<TreasuryView>("/treasury");
  const cluster = cfg?.cluster ?? "mainnet-beta";
  if (!data) return <div className="wrap"><div className="loading">Loading…</div></div>;
  const w = data.wallets;
  const pct = (b: number) => `${b / 100}%`;
  return (
    <div className="wrap">
      <div className="pagehead">
        <h1>Treasury</h1>
        <p>Every SOL of $BLINDBENCH creator fees that is claimed gets split every 5 minutes, in one Solana transaction: {pct(data.bps.treasury)} to the treasury, {pct(data.bps.llm)} to pay for the LLM models, and {pct(data.bps.buyback)} to a wallet that buys {TOKEN_LABEL} on the market and burns it.</p>
      </div>

      <section className="box tsclock">
        <div><span className="mut">Next split in</span><b className="mono">{data.enabled ? countdown(Math.max(0, data.nextTs - now)) : "—"}</b></div>
        <div><span className="mut">Claimed, waiting for it</span><b className="mono">{sol(data.pending, 4)} SOL</b></div>
        <div><span className="mut">Split so far</span><b className="mono">{sol(data.totals.claimed, 3)} SOL</b></div>
        <div><span className="mut">Burned by buybacks</span><b className="mono">{tok(w.buyback.burned)}</b></div>
        {data.claimWallet && <p className="mut tsfrom">Fees are claimed into <Addr a={data.claimWallet} cluster={cluster} /></p>}
        {!data.enabled && <p className="mut tsfrom">The split is not switched on yet.</p>}
      </section>

      <div className="tsflow">
        <div className="box tscard">
          <div className="tspct">{pct(data.bps.treasury)}</div>
          <h3>Treasury</h3>
          <p className="s">Runs and grows the project.</p>
          <Addr a={w.treasury.address} cluster={cluster} />
          <div className="kv"><span>Received from splits</span><b>{sol(w.treasury.received, 4)} SOL</b></div>
          <div className="kv"><span>Balance now</span><b>{w.treasury.balance === null ? "—" : `${sol(w.treasury.balance, 4)} SOL`}</b></div>
        </div>
        <div className="box tscard">
          <div className="tspct">{pct(data.bps.llm)}</div>
          <h3>LLM models</h3>
          <p className="s">Pays for every model call in the duels.</p>
          <Addr a={w.llm.address} cluster={cluster} />
          <div className="kv"><span>Received from splits</span><b>{sol(w.llm.received, 4)} SOL</b></div>
          <div className="kv"><span>Balance now</span><b>{w.llm.balance === null ? "—" : `${sol(w.llm.balance, 4)} SOL`}</b></div>
        </div>
        <div className="box tscard burn">
          <div className="tspct">{pct(data.bps.buyback)}</div>
          <h3>Buyback &amp; burn</h3>
          <p className="s">Buys {TOKEN_LABEL} and burns every token it buys.</p>
          <Addr a={w.buyback.address} cluster={cluster} />
          <div className="kv"><span>Received from splits</span><b>{sol(w.buyback.received, 4)} SOL</b></div>
          <div className="kv"><span>SOL spent on buybacks</span><b>{sol(w.buyback.spent, 4)} SOL</b></div>
          <div className="kv"><span>Tokens bought</span><b>{tok(w.buyback.bought)}</b></div>
          <div className="kv"><span>Tokens burned</span><b>{tok(w.buyback.burned)}</b></div>
        </div>
      </div>

      <section className="box section scroll-x">
        <h3>Split and burn history</h3>
        <p className="s">One row per 5-minute split that had claimed fees in it. Every amount links to its Solana transaction.</p>
        {data.cycles.length === 0 ? <p className="mut" style={{ margin: 0 }}>No splits yet. The first one runs at the next 5-minute mark after a claim.</p> : (
          <table className="tbl">
            <thead><tr><th>Time</th><th className="r">Claimed</th><th className="r">Treasury 50%</th><th className="r">LLM 30%</th><th className="r">Buyback 20%</th><th className="r">Tokens burned</th><th>Proof</th></tr></thead>
            <tbody>
              {data.cycles.map((c) => (
                <tr key={c.id}>
                  <td className="mut">{dateLocal(c.ts)}</td>
                  <td className="r mono">{sol(c.claimed, 4)}</td>
                  <td className="r mono">{sol(c.treasury, 4)}</td>
                  <td className="r mono">{sol(c.llm, 4)}</td>
                  <td className="r mono">{sol(c.buyback, 4)}</td>
                  <td className="r mono">{c.burnSig ? tok(c.bought) : c.buyStatus === "skipped" ? <span className="mut">kept for fees</span> : c.buyStatus === "failed" ? <span className="mut">buy failed</span> : <span className="mut">buying…</span>}</td>
                  <td className="tsproof"><Tx sig={c.sendSig} cluster={cluster} label="split" />{c.buySig && <Tx sig={c.buySig} cluster={cluster} label="buy" />}{c.burnSig && <Tx sig={c.burnSig} cluster={cluster} label="burn" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
