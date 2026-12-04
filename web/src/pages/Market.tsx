import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useLive, type MarketDetail, type PortfolioRow, type TaskRow } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { amt, dateLocal, sol } from "../lib/format";
import { BetSlip, PoolChart, Poster, Scorecard, TaskList } from "../components/fight";
import { MarketTabs, SeriesNav } from "../components/social";

export function MarketPage() {
  const { id } = useParams();
  const cfg = useConfig();
  const wallet = useWallet();
  const { data, error } = useLive<MarketDetail>(`/markets/${id}`, [id]);
  const m = data?.market;
  const revealed = !!m && (m.phase !== "open" || Date.now() / 1000 >= m.lockTs);
  const tasks = useLive<{ tasks: TaskRow[] }>(revealed ? `/markets/${id}/tasks` : null, [id, revealed]);
  const mine = useLive<PortfolioRow[]>(wallet.publicKey ? `/portfolio/${wallet.publicKey.toBase58()}` : null, [wallet.publicKey?.toBase58()]);
  const [side, setSide] = useState(1);
  if (error) return <div className="wrap"><div className="empty" style={{ marginTop: 40 }}><b>Duel not found</b><Link to="/markets" className="cb">Back to markets</Link></div></div>;
  if (!data || !m) return <div className="wrap loading">Loading duel…</div>;
  const pos = mine.data?.find((p) => p.market.id === m.id);
  return (
    <div className="wrap">
      <Link to="/markets" className="back">← Markets</Link>
      {data.series && <SeriesNav items={data.series.items} current={m.id} />}
      <Poster m={m} tape={data.tape} side={side} onSide={setSide} label={`${m.duration}-min lane`} />
      <div className="grid2b">
        <div>
          {data.scorecard && <Scorecard rounds={data.scorecard} nameA={m.a.name} nameB={m.b.name} title={m.phase === "grading" ? "Live scorecard" : "Scorecard"} sub={`${m.taskCount} sealed tasks · passed by type`} />}
          {m.phase === "void" && <div className="box section"><h3>Refunded</h3><p className="s">{m.runError ?? (m.a.score === m.b.score && m.timeA === m.timeB && m.a.score > 0 ? "Same tasks solved in the same time." : "One side had no bets, or the duel could not run.")} Every bet was returned in full, no fee taken.</p></div>}
          <div className="box section">
            <h3>Where the money sits</h3>
            <p className="s">Share of the pool on {m.a.name} over time (purple) · dashed line = 50%</p>
            <PoolChart history={data.history} />
          </div>
          <div className="box section">
            <h3>Tasks {revealed ? "& answers" : "(sealed)"}</h3>
            {revealed ? (
              tasks.data ? <TaskList tasks={tasks.data.tasks} nameA={m.a.name} nameB={m.b.name} /> : <p className="mut">Loading tasks…</p>
            ) : (
              <p className="s">The {m.taskCount} tasks and their answers are fixed by a hash committed on Solana before betting opened. They are revealed the moment betting locks and both models get them at the same time.<br /><br /><span className="hash">commitment {m.commitment}</span></p>
            )}
            <p className="note"><Link to={`/verify/${m.id}`} className="cb">Verify this duel yourself →</Link></p>
          </div>
        </div>
        <div className="slipcol">
          {m.phase === "open" ? <BetSlip m={m} side={side} setSide={setSide} /> : (
            <div className="box">
              <h3>{m.phase === "grading" ? "Running live" : m.phase === "settled" ? "Settled" : "Refunded"}</h3>
              <p className="s">{m.phase === "grading" ? `Betting is closed. Both models are answering the same ${m.taskCount} tasks right now; result by ${new Date(m.endsTs * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : m.phase === "settled" ? `${m.winner === 1 ? m.a.name : m.b.name} won ${m.a.score}–${m.b.score}${m.a.score === m.b.score ? ` on speed (${(m.timeA / 1000).toFixed(1)}s vs ${(m.timeB / 1000).toFixed(1)}s)` : ""}. Winners were paid automatically.` : "All stakes returned."}</p>
              <div className="kv"><span>Pool</span><b>{amt(m, m.pool, 3)}</b></div>
              {m.phase === "settled" && m.currency !== "token" && <div className="kv"><span>Fee</span><b>{sol(m.fee, 3)} SOL</b></div>}
              {m.currency === "token" && m.prize > 0 && <div className="kv"><span>SOL prize for winners</span><b>{sol(m.prize, 3)} SOL</b></div>}
              {m.currency === "token" && m.burn > 0 && <div className="kv"><span>Burned</span><b>{amt(m, m.burn)} {m.burnSig && cfg ? <a href={explorer(cfg.cluster, "tx", m.burnSig)} target="_blank" rel="noreferrer" className="cb">view tx</a> : "· pending"}</b></div>}
              {m.phase === "settled" && <div className="kv"><span>Paid out so far</span><b>{amt(m, m.paidOut, 3)}</b></div>}
              {m.settledTs > 0 && <div className="kv"><span>Finished</span><b>{dateLocal(m.settledTs)}</b></div>}
              {m.settleSig && cfg && <div className="kv"><span>Settlement</span><b><a href={explorer(cfg.cluster, "tx", m.settleSig)} target="_blank" rel="noreferrer" className="cb">view tx</a></b></div>}
            </div>
          )}
          {pos && (
            <div className="box section">
              <h3>Your position</h3>
              {pos.amountA > 0 && <div className="kv"><span>On {m.a.name}</span><b>{amt(m, pos.amountA, 3)}</b></div>}
              {pos.amountB > 0 && <div className="kv"><span>On {m.b.name}</span><b>{amt(m, pos.amountB, 3)}</b></div>}
              {m.phase === "open" && pos.amountA > 0 && <div className="kv"><span>Pays now if A wins</span><b>{amt(m, pos.potentialA, 3)}</b></div>}
              {m.phase === "open" && pos.amountB > 0 && <div className="kv"><span>Pays now if B wins</span><b>{amt(m, pos.potentialB, 3)}</b></div>}
              {pos.payout !== null && <div className="kv"><span>Payout</span><b>{amt(m, pos.payout, 3)} {pos.claimed ? "· paid" : "· sending"}</b></div>}
            </div>
          )}
          <MarketTabs m={m} activity={data.activity} holders={data.holders ?? { a: [], b: [] }} commentCount={data.commentCount ?? 0} holds={!!pos && pos.stake > 0} cluster={cfg?.cluster} />
        </div>
      </div>
    </div>
  );
}
