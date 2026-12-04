import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { bump, useLive, useNow, type LongMarket } from "../lib/api";
import { useConfig, useToast } from "../lib/ctx";
import { connection, explorer, placeLongBet } from "../lib/chain";
import { cents, countdown, dateLocal, mult, sol } from "../lib/format";

const PHASE: Record<LongMarket["phase"], string> = { open: "Betting open", running: "Betting closed · week running", settled: "Settled", void: "Refunded" };

function When({ m }: { m: LongMarket }) {
  const now = useNow();
  if (m.phase === "open") return <>betting closes in <b className="mono">{countdown(m.lockTs - now)}</b></>;
  if (m.phase === "running") return <>week ends in <b className="mono">{countdown(Math.max(0, m.endTs - now))}</b></>;
  return <>ended {dateLocal(m.endTs)}</>;
}

/** List of weekly markets: the current one on top, past ones below. */
export function Weekly() {
  const { publicKey } = useWallet();
  const { data } = useLive<LongMarket[]>(`/weekly${publicKey ? `?user=${publicKey.toBase58()}` : ""}`, [publicKey?.toBase58()]);
  return (
    <div className="wrap">
      <div className="pagehead"><h1>Weekly markets</h1><p>One question a week: which model wins the most duels from Monday to Monday (UTC)? Betting is open for the first three days, then the duels decide it. <Link to="/docs/weekly" className="cb">How it works →</Link></p></div>
      {!data ? <div className="loading">Loading…</div> : data.length === 0 ? <div className="box section"><p className="mut" style={{ margin: 0 }}>The first weekly market opens on Monday 00:00 UTC.</p></div> : (
        <div className="weeklist">
          {data.map((m) => {
            const lead = [...m.options].sort((a, b) => b.wins - a.wins || a.losses - b.losses)[0];
            return (
              <Link key={m.id} to={`/weekly/${m.id}`} className="box weekcard">
                <div className="mut" style={{ fontSize: 13 }}>{PHASE[m.phase]} · <When m={m} /></div>
                <h3 style={{ margin: "6px 0 10px" }}>{m.title}</h3>
                <div className="kv"><span>Pool</span><b>{sol(m.pool, 2)} SOL</b></div>
                <div className="kv"><span>{m.phase === "settled" ? "Winner" : "Leading"}</span><b>{m.phase === "settled" && m.winner >= 0 ? m.options[m.winner]?.name : lead ? `${lead.name} (${lead.wins}W)` : "—"}</b></div>
                {m.mine.length > 0 && <div className="kv"><span>Your stake</span><b>{sol(m.mine.reduce((s, x) => s + x.amount, 0), 3)} SOL</b></div>}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LongSlip({ m, opt, setOpt }: { m: LongMarket; opt: number; setOpt: (i: number) => void }) {
  const cfg = useConfig();
  const wallet = useWallet();
  const modal = useWalletModal();
  const toast = useToast();
  const now = useNow();
  const [amount, setAmount] = useState("0.2");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  useEffect(() => {
    if (!wallet.publicKey) { setBalance(null); return; }
    let alive = true;
    connection.getBalance(wallet.publicKey).then((b) => alive && setBalance(b)).catch(() => {});
    return () => { alive = false; };
  }, [wallet.publicKey, busy]);
  const o = m.options[opt];
  const lamports = Math.max(0, Math.round(Number(amount || 0) * LAMPORTS_PER_SOL));
  const est = useMemo(() => {
    if (!lamports || !o) return { payout: 0, mult: 0 };
    const payout = (lamports * (m.pool + lamports) * (1 - m.feeBps / 10000)) / (o.total + lamports);
    return { payout, mult: payout / lamports };
  }, [lamports, m.pool, m.feeBps, o]);
  const locked = m.phase !== "open" || now >= m.lockTs;
  const minBet = cfg?.minBet ?? 0.01 * LAMPORTS_PER_SOL;

  async function go() {
    setErr(null);
    if (!wallet.connected) { modal.setVisible(true); return; }
    if (!cfg?.pool) { setErr("Betting is not configured on the server yet"); return; }
    if (cfg.paused) { setErr("Betting is paused right now"); return; }
    if (lamports < minBet) { setErr(`Minimum bet is ${sol(minBet, 2)} SOL`); return; }
    if (balance !== null && lamports + 100_000 > balance) { setErr("Not enough SOL (keep ~0.0001 SOL for the network fee)"); return; }
    setBusy(true);
    try {
      const r = await placeLongBet(wallet, cfg.pool, m.id, opt, BigInt(lamports));
      const view = <a href={explorer(cfg.cluster, "tx", r.sig)} target="_blank" rel="noreferrer">View</a>;
      if (r.status === "refund" || r.status === "refunded") toast(<>Not counted: {r.reason ?? "the bet could not be accepted"}. Your {sol(lamports, 2)} SOL is being sent back. {view}</>, true);
      else toast(<>Bet placed: {sol(lamports, 2)} SOL on {o.name} for the week. {view}</>);
      bump();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!o) return null;
  return (
    <div className="box slip">
      <h3>Bet slip</h3>
      <p className="s">Week #{m.id} · {locked ? "betting closed" : <>closes in {countdown(m.lockTs - now)}</>}</p>
      <label className="amt"><select value={opt} onChange={(e) => setOpt(Number(e.target.value))} disabled={locked} aria-label="Model" className="wsel">{m.options.map((x, i) => <option key={x.key} value={i}>{x.name}</option>)}</select></label>
      <label className="amt"><input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} disabled={locked} aria-label="Amount in SOL" /><span>SOL</span></label>
      <div className="chips">{["0.1", "0.5", "1"].map((v) => <button key={v} onClick={() => setAmount(v)}>{v}</button>)}</div>
      <div className="kv"><span>Price now (share of pool)</span><b>{cents(o.price)}</b></div>
      <div className="kv"><span>To win if {o.name} tops the week</span><b>≈ {sol(est.payout, 3)} SOL</b></div>
      <div className="kv"><span>Multiplier after your bet</span><b>{mult(est.mult)}</b></div>
      <div className="kv"><span>Platform fee</span><b>{(m.feeBps / 100).toFixed(m.feeBps % 100 ? 1 : 0)}% of the pool</b></div>
      <div className="kv"><span>Tie on wins</span><b>fewer losses wins, else refund</b></div>
      {wallet.publicKey && <div className="kv"><span>Wallet balance</span><b>{balance === null ? "…" : `${sol(balance, 3)} SOL`}</b></div>}
      <button className="cta" onClick={go} disabled={busy || locked}>{locked ? "Betting closed" : busy ? "Confirm in wallet…" : wallet.connected ? `Back ${o.name}` : "Connect wallet to bet"}</button>
      {err && <div className="err">{err}</div>}
    </div>
  );
}

export function WeeklyPage() {
  const { id = "" } = useParams();
  const cfg = useConfig();
  const { publicKey } = useWallet();
  const { data: m, error } = useLive<LongMarket>(`/weekly/${id}${publicKey ? `?user=${publicKey.toBase58()}` : ""}`, [id, publicKey?.toBase58()]);
  const [opt, setOpt] = useState(0);
  if (error) return <div className="wrap"><div className="pagehead"><h1>Not found</h1><p>{error}. <Link to="/weekly" className="cb">All weekly markets →</Link></p></div></div>;
  if (!m) return <div className="wrap"><div className="loading">Loading…</div></div>;
  const ranked = m.options.map((o, i) => ({ ...o, i })).sort((a, b) => b.wins - a.wins || a.losses - b.losses);
  return (
    <div className="wrap">
      <div className="pagehead"><h1>{m.title}</h1><p>{PHASE[m.phase]} · <When m={m} /> · pool <b>{sol(m.pool, 2)} SOL</b>. Every graded duel these six models fight this week counts, in every lane.</p></div>
      <div className="grid2b">
        <div>
          <div className="box scroll-x">
            <table className="tbl">
              <thead><tr><th>#</th><th>Model</th><th className="r">Wins</th><th className="r">Losses</th><th className="r">Price</th><th className="r">Pays</th><th className="r">Pool</th><th className="r">Wallets</th></tr></thead>
              <tbody>
                {ranked.map((o, r) => (
                  <tr key={o.key} className={`${opt === o.i ? "selrow" : ""}${m.phase === "settled" && m.winner === o.i ? " winrow" : ""}`} onClick={() => setOpt(o.i)} style={{ cursor: "pointer" }}>
                    <td className="mono mut">{r + 1}</td>
                    <td><Link to={`/model/${o.key}`} className="nm mlink" onClick={(e) => e.stopPropagation()}>{o.name}</Link>{m.phase === "settled" && m.winner === o.i && <span className="crown" style={{ marginLeft: 8 }}>WINNER</span>}<div className="mut" style={{ fontSize: 12 }}>{o.org}</div></td>
                    <td className="r mono">{o.wins}</td>
                    <td className="r mono">{o.losses}</td>
                    <td className="r mono">{cents(o.price)}</td>
                    <td className="r mono">{mult(o.mult)}</td>
                    <td className="r mono">{sol(o.total, 2)}</td>
                    <td className="r mono">{o.bettors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {m.mine.length > 0 && (
            <div className="box section">
              <h3>Your bets</h3>
              {m.mine.map((x) => (
                <div key={x.option} className="kv"><span>{m.options[x.option]?.name}</span><b>{sol(x.amount, 3)} SOL{x.payout ? ` → ${sol(x.payout, 3)} SOL` : ""}{x.claim_sig && cfg ? <> · <a href={explorer(cfg.cluster, "tx", x.claim_sig)} target="_blank" rel="noreferrer" className="cb">paid ↗</a></> : null}</b></div>
              ))}
            </div>
          )}
          <div className="box section">
            <h3>Proofs</h3>
            <div className="kv"><span>Opened</span><b>{dateLocal(m.openTs)}</b></div>
            <div className="kv"><span>Betting closes</span><b>{dateLocal(m.lockTs)}</b></div>
            <div className="kv"><span>Week ends</span><b>{dateLocal(m.endTs)}</b></div>
            {m.createSig && cfg && <div className="kv"><span>Open memo</span><b><a href={explorer(cfg.cluster, "tx", m.createSig)} target="_blank" rel="noreferrer" className="cb">tx ↗</a></b></div>}
            {m.settleSig && cfg && <div className="kv"><span>Result memo</span><b><a href={explorer(cfg.cluster, "tx", m.settleSig)} target="_blank" rel="noreferrer" className="cb">tx ↗</a></b></div>}
            {m.note && <div className="kv"><span>Note</span><b>{m.note}</b></div>}
          </div>
        </div>
        <div className="slipcol"><LongSlip m={m} opt={opt} setOpt={setOpt} /></div>
      </div>
    </div>
  );
}
