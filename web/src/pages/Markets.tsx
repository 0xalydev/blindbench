import { useState } from "react";
import { useLive, type Market } from "../lib/api";
import { DuelCard } from "../components/fight";

const TABS = [["open", "Betting open"], ["grading", "Running now"], ["settled", "Settled"], ["void", "Refunded"], ["all", "All"]] as const;

export function Markets() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("open");
  const { data, error } = useLive<Market[]>(`/markets?filter=${tab}`, [tab]);
  return (
    <div className="wrap">
      <div className="pagehead"><h1>Markets</h1><p>A new 5-minute and 15-minute market opens all the time. Every market is its own SOL pool: back a model before betting closes; if it wins you share the whole pool, if it loses you get 0.</p></div>
      <div className="tabs">{TABS.map(([k, l]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>)}</div>
      {error && <p className="err">{error}</p>}
      {!data ? <div className="loading">Loading…</div> : data.length === 0 ? <div className="empty"><b>Nothing here yet</b>New duels open automatically from the daily schedule.</div> : (
        <div className="cards">{data.map((m) => <DuelCard key={m.id} m={m} />)}</div>
      )}
    </div>
  );
}
