import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useLive, type Activity, type LaneView } from "../lib/api";
import { useConfig } from "../lib/ctx";
import { ActivityFeed, BetSlip, Countdown, LivePanel, Poster, ResultsRibbon, StatsStrip } from "../components/fight";
import { timeLocal } from "../lib/format";
import { BurnTracker } from "../components/burns";

export function Home() {
  const [params, setParams] = useSearchParams();
  const laneKey = params.get("lane") ?? "5m";
  const { data, error } = useLive<LaneView>(`/lanes/${laneKey}`, [laneKey]);
  const acts = useLive<Activity[]>("/activity");
  const cfg = useConfig();
  const [side, setSide] = useState(1);

  if (error) return <div className="wrap loading">Could not load markets: {error}</div>;
  if (!data) return <div className="wrap loading">Loading markets…</div>;
  const m = data.trading;
  const laneInfo = data.lanes.find((l) => l.key === data.lane);
  return (
    <div className="wrap">
      <div className="lanebar">
        <div className="lanetabs">
          {data.lanes.map((l) => <button key={l.key} className={l.key === data.lane ? "on" : ""} onClick={() => setParams({ lane: l.key })}>{l.label.toUpperCase()}</button>)}
        </div>
        <span className="hint">
          {laneInfo ? <>A new duel every {laneInfo.minutes} minutes · {laneInfo.tasks} sealed tasks · winners take the pool</> : null}
          {data.next && <> · next: {data.next.a.name} vs {data.next.b.name} at {timeLocal(data.next.lockTs)}</>}
        </span>
      </div>
      {m ? (
        <Poster m={m} tape={data.tape} side={side} onSide={setSide} label={`Next fight · ${laneInfo?.label ?? ""} lane`} />
      ) : (
        <div className="empty" style={{ marginTop: 14 }}><b>Next market is opening</b>Markets open every {laneInfo?.minutes ?? 5} minutes. This page updates by itself.</div>
      )}
      <ResultsRibbon results={data.results} />
      <div className="grid2b">
        <div>
          {data.live ? <LivePanel m={data.live} tasks={data.liveTasks} /> : <div className="box"><h3>Nothing running yet</h3><p className="s">The duel for the current market starts when its betting closes{m ? <> (in <Countdown to={m.lockTs} />)</> : null}.</p></div>}
          <div className="box section">
            <h3>How this lane works</h3>
            <p className="s" style={{ lineHeight: 1.6, marginBottom: 0 }}>
              Bet on the next fight while the current one runs. When betting closes, both models get the same sealed tasks at the same moment and code grades every answer live.
              More tasks solved wins; if tasks are equal the faster model wins. The winning side splits the whole pool ({cfg ? cfg.feeBps / 100 : 3}% fee), the losing side gets 0, and the next market is already open.
              {" "}<Link to="/docs/how-it-works" className="cb">Read the rules →</Link>
            </p>
          </div>
          <div className="box section">
            <h3>Live bets</h3>
            <p className="s">Across every market</p>
            <ActivityFeed items={(acts.data ?? []).slice(0, 8)} cluster={cfg?.cluster} />
          </div>
        </div>
        <div className="slipcol">
          {m && <BetSlip m={m} side={side} setSide={setSide} />}
        </div>
      </div>
      <BurnTracker />
      <StatsStrip s={data.stats} />
    </div>
  );
}
