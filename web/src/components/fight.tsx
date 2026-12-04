import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { bump, useNow, type Activity, type Market, type Record_, type Round, type Stats, type TaskRow } from "../lib/api";
import { useConfig, useToast } from "../lib/ctx";
import { connection, explorer, placeBet, placeTokenBet, tokenBalance } from "../lib/chain";
import { ago, amt, cents, countdown, KIND_LABEL, mult, pct, short, sol, timeLocal, tok, TOKEN_LABEL, TOKEN_UNIT } from "../lib/format";

export const splitName = (n: string) => {
  const i = n.lastIndexOf(" ");
  return i > 0 ? [n.slice(0, i), n.slice(i + 1)] : [n];
};

export function PhaseBadge({ m }: { m: Market }) {
  const now = useNow();
  const phase = m.phase === "open" && now >= m.lockTs ? "grading" : m.phase;
  const label = { open: "Betting open", grading: "Running live", settled: "Settled", void: "Refunded" }[phase];
  return <span className={`badge ${phase}`}>{(phase === "open" || phase === "grading") && <i className="dot" />}{label}</span>;
}

export function Countdown({ to }: { to: number }) {
  const now = useNow();
  return <>{countdown(to - now)}</>;
}

function TapeRow({ a, label, b, better }: { a: string; label: string; b: string; better?: "a" | "b" | null }) {
  return (
    <div className="trow">
      <div className={better === "a" ? "wa" : ""}>{a}</div>
      <div className="m">{label}</div>
      <div className={`rr ${better === "b" ? "wb" : ""}`}>{b}</div>
    </div>
  );
}
const cmpBetter = (x: number | null | undefined, y: number | null | undefined, lowerWins = false): "a" | "b" | null => {
  if (x === null || x === undefined || y === null || y === undefined || x === y) return null;
  return (lowerWins ? x < y : x > y) ? "a" : "b";
};

export function Tape({ a, b }: { a: Record_; b: Record_ }) {
  const sec = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(1)} s`);
  return (
    <div className="tape">
      <TapeRow a={pct(a.winRate)} label="Win rate · 30 days" b={pct(b.winRate)} better={cmpBetter(a.winRate, b.winRate)} />
      <TapeRow a={pct(a.solvedRate)} label="Tasks solved" b={pct(b.solvedRate)} better={cmpBetter(a.solvedRate, b.solvedRate)} />
      <TapeRow a={pct(a.passRate.code)} label="Code pass rate" b={pct(b.passRate.code)} better={cmpBetter(a.passRate.code, b.passRate.code)} />
      <TapeRow a={pct(a.passRate.math)} label="Math exact answer" b={pct(b.passRate.math)} better={cmpBetter(a.passRate.math, b.passRate.math)} />
      <TapeRow a={pct(a.passRate.sql)} label="SQL correct rows" b={pct(b.passRate.sql)} better={cmpBetter(a.passRate.sql, b.passRate.sql)} />
      <TapeRow a={sec(a.avgLatencyMs)} label="Avg time per task" b={sec(b.avgLatencyMs)} better={cmpBetter(a.avgLatencyMs, b.avgLatencyMs, true)} />
      <TapeRow a={`${a.wins}-${a.losses}${a.draws ? `-${a.draws}` : ""}`} label="Record (W-L)" b={`${b.wins}-${b.losses}${b.draws ? `-${b.draws}` : ""}`} />
      <div className="trow"><div className="wl">{a.last.length ? a.last.map((r, i) => <span key={i} className={r}>{r}</span>) : "—"}</div><div className="m">Last 5 duels</div><div className="rr wl">{b.last.length ? b.last.map((r, i) => <span key={i} className={r}>{r}</span>) : "—"}</div></div>
    </div>
  );
}

/** The fight-card poster. Clicking an odds bar picks that corner in the bet slip. */
export function Poster({ m, tape, side, onSide, label = "Main event" }: { m: Market; tape?: { a: Record_; b: Record_ } | null; side?: number; onSide?: (s: number) => void; label?: string }) {
  const now = useNow();
  const locked = now >= m.lockTs || m.phase !== "open";
  const done = m.phase === "settled";
  return (
    <section className="poster">
      <div className="ev"><span>{label} · #{String(m.id).padStart(4, "0")}</span><span>{m.currency === "token" ? "Holder duel · " : ""}{m.duration}-min duel · {m.taskCount} sealed tasks · graded by code</span><span>On Solana</span></div>
      <div className="billing">
        <div className="fn l">
          <small>Purple corner · {m.a.org}</small>
          <Link to={`/model/${m.a.key}`} className="mlink">{splitName(m.a.name).map((p, i) => <span key={i}>{p}{i === 0 && <br />}</span>)}</Link>
          {done && m.winner === 1 && <div><span className="crown">WINNER</span></div>}
        </div>
        <div className="vs">
          {done || m.phase === "void" ? (
            <><div className="t">Final score</div><div className="score"><span className="ca">{m.a.score}</span> – <span className="cb">{m.b.score}</span></div><PhaseBadge m={m} /></>
          ) : locked ? (
            <><div className="v">VS</div><div className="t">Models are running</div><div style={{ marginTop: 8 }}><PhaseBadge m={m} /></div></>
          ) : (
            <><div className="v">VS</div><div className="t">Betting closes</div><div className="c"><Countdown to={m.lockTs} /></div></>
          )}
        </div>
        <div className="fn r">
          <small>Green corner · {m.b.org}</small>
          <Link to={`/model/${m.b.key}`} className="mlink">{splitName(m.b.name).map((p, i) => <span key={i}>{p}{i === 0 && <br />}</span>)}</Link>
          {done && m.winner === 2 && <div><span className="crown">WINNER</span></div>}
        </div>
      </div>
      <div className="odds">
        <button className={`od l${side === 1 ? " sel" : ""}${done && m.winner !== 1 ? " dim" : ""}`} onClick={() => onSide?.(1)} disabled={locked}>
          <span>{amt(m, m.a.total)} · {m.a.bettors} wallets<br /><small>{m.currency === "token" ? (m.prize > 0 ? `wins ${sol(m.prize, 3)} SOL prize` : "lose = burned") : `pays ${mult(m.a.mult)}`}</small></span><b>{cents(m.priceA)}</b>
        </button>
        <button className={`od r${side === 2 ? " sel" : ""}${done && m.winner !== 2 ? " dim" : ""}`} onClick={() => onSide?.(2)} disabled={locked}>
          <b>{cents(1 - m.priceA)}</b><span style={{ textAlign: "right" }}>{amt(m, m.b.total)} · {m.b.bettors} wallets<br /><small>{m.currency === "token" ? (m.prize > 0 ? `wins ${sol(m.prize, 3)} SOL prize` : "lose = burned") : `pays ${mult(m.b.mult)}`}</small></span>
        </button>
      </div>
      {tape ? <Tape a={tape.a} b={tape.b} /> : <div style={{ height: 30 }} />}
    </section>
  );
}

export function BetSlip(props: { m: Market; side: number; setSide: (s: number) => void }) {
  return props.m.currency === "token" ? <TokenBetSlip {...props} /> : <SolBetSlip {...props} />;
}

/** Holder duel: bet project tokens. Win = tokens back (+ a share of the SOL prize, if the duel has one). Lose = tokens burned. */
function TokenBetSlip({ m, side, setSide }: { m: Market; side: number; setSide: (s: number) => void }) {
  const cfg = useConfig();
  const wallet = useWallet();
  const modal = useWalletModal();
  const toast = useToast();
  const now = useNow();
  const t = cfg?.token ?? null;
  const [amount, setAmount] = useState(String(t?.minBet ?? 10000));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [bal, setBal] = useState<{ tok: number; sol: number } | null>(null);
  useEffect(() => {
    if (!wallet.publicKey || !t) { setBal(null); return; }
    let alive = true;
    Promise.all([tokenBalance(wallet.publicKey, t), connection.getBalance(wallet.publicKey)]).then(([a, b]) => alive && setBal({ tok: a, sol: b })).catch(() => {});
    return () => { alive = false; };
  }, [wallet.publicKey, busy, t]);
  const units = Math.max(0, Math.round(Number(amount || 0) * TOKEN_UNIT));
  const mine = side === 1 ? m.a : m.b;
  const share = units ? (m.prize * units) / (mine.total + units) : 0;
  const locked = now >= m.lockTs || m.phase !== "open";
  const minUnits = (t?.minBet ?? 10000) * TOKEN_UNIT;

  async function go() {
    setErr(null);
    if (!wallet.connected) { modal.setVisible(true); return; }
    if (!t || !t.poolAccount) { setErr("Holder duels are not set up on the server yet"); return; }
    if (cfg?.paused) { setErr("Betting is paused right now"); return; }
    if (units < minUnits) { setErr(`Minimum bet is ${tok(minUnits)} ${TOKEN_LABEL}`); return; }
    if (bal && units > bal.tok) { setErr(`Not enough ${TOKEN_LABEL} in this wallet`); return; }
    if (bal && bal.sol < 100_000) { setErr("Keep ~0.0001 SOL in the wallet for the network fee"); return; }
    setBusy(true);
    try {
      const r = await placeTokenBet(wallet, t, m.id, side, BigInt(units));
      const view = <a href={explorer(cfg!.cluster, "tx", r.sig)} target="_blank" rel="noreferrer">View</a>;
      if (r.status === "refund" || r.status === "refunded") toast(<>Not counted: {r.reason ?? "the bet could not be accepted"}. Your tokens are being sent back. {view}</>, true);
      else toast(<>Bet placed: {tok(units)} {TOKEN_LABEL} on {mine.name}. {view}</>);
      bump();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="box slip">
      <h3>Holder bet</h3>
      <p className="s">#{String(m.id).padStart(4, "0")} · bet with {TOKEN_LABEL} · {locked ? "betting closed" : <>closes in <Countdown to={m.lockTs} /></>}</p>
      <div className="tog">
        <button className={`a${side === 1 ? " on" : ""}`} onClick={() => setSide(1)}>{m.a.name}</button>
        <button className={`b${side === 2 ? " on" : ""}`} onClick={() => setSide(2)}>{m.b.name}</button>
      </div>
      <label className="amt"><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))} disabled={locked} aria-label={`Amount in ${TOKEN_LABEL}`} /><span>{TOKEN_LABEL}</span></label>
      <div className="chips">{["10000", "50000", "100000"].map((v) => <button key={v} onClick={() => setAmount(v)}>{tok(Number(v) * TOKEN_UNIT)}</button>)}<button onClick={() => bal && setAmount(String(Math.floor(bal.tok / TOKEN_UNIT)))}>Max</button></div>
      {m.prize > 0 && <div className="kv"><span>SOL prize for the winners</span><b>{sol(m.prize, 3)} SOL</b></div>}
      <div className="kv"><span>If {mine.name} wins</span><b>{m.prize > 0 ? <>tokens back + ≈ {sol(share, 4)} SOL</> : "all your tokens back"}</b></div>
      <div className="kv"><span>If {mine.name} loses</span><b>your tokens are burned</b></div>
      <div className="kv"><span>Tie or one side empty</span><b>all tokens back</b></div>
      {wallet.publicKey && <div className="kv"><span>Your {TOKEN_LABEL}</span><b>{bal === null ? "…" : tok(bal.tok)}</b></div>}
      <button className={`cta ${side === 1 ? "a" : "b"}`} onClick={go} disabled={busy || locked}>
        {locked ? "Betting closed" : busy ? "Confirm in wallet…" : wallet.connected ? `Back ${mine.name}` : "Connect wallet to bet"}
      </button>
      {err && <div className="err">{err}</div>}
      <p className="note">Holder duels take no fee. Winners get every token they staked back{m.prize > 0 ? " and share the SOL prize by tokens staked" : ""}. Every token on the losing side is burned for good. If the models fail, the result is a tie, or one side has no bets, everyone gets all tokens back and nothing is burned.</p>
    </div>
  );
}

function SolBetSlip({ m, side, setSide }: { m: Market; side: number; setSide: (s: number) => void }) {
  const cfg = useConfig();
  const wallet = useWallet();
  const modal = useWalletModal();
  const toast = useToast();
  const now = useNow();
  const [amount, setAmount] = useState("0.5");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  useEffect(() => {
    if (!wallet.publicKey) { setBalance(null); return; }
    let alive = true;
    connection.getBalance(wallet.publicKey).then((b) => alive && setBalance(b)).catch(() => {});
    return () => { alive = false; };
  }, [wallet.publicKey, busy]);

  const feeBps = m.feeBps;
  const lamports = Math.max(0, Math.round(Number(amount || 0) * LAMPORTS_PER_SOL));
  const mine = side === 1 ? m.a : m.b;
  const est = useMemo(() => {
    if (!lamports) return { payout: 0, mult: 0 };
    const pool = (m.pool + lamports) * (1 - feeBps / 10000);
    const payout = (lamports * pool) / (mine.total + lamports);
    return { payout, mult: payout / lamports };
  }, [lamports, m.pool, mine.total, feeBps]);
  const locked = now >= m.lockTs || m.phase !== "open";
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
      const r = await placeBet(wallet, cfg.pool, m.id, side, BigInt(lamports));
      const view = <a href={explorer(cfg.cluster, "tx", r.sig)} target="_blank" rel="noreferrer">View</a>;
      if (r.status === "refund" || r.status === "refunded") toast(<>Not counted: {r.reason ?? "the bet could not be accepted"}. Your {sol(lamports, 2)} SOL is being sent back. {view}</>, true);
      else toast(<>Bet placed: {sol(lamports, 2)} SOL on {mine.name}. {view}</>);
      bump();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const setMax = () => balance !== null && setAmount(Math.max(0, (balance - 200_000) / LAMPORTS_PER_SOL).toFixed(3));
  return (
    <div className="box slip">
      <h3>Bet slip</h3>
      <p className="s">#{String(m.id).padStart(4, "0")} · {locked ? "betting closed" : <>closes in <Countdown to={m.lockTs} /></>}</p>
      <div className="tog">
        <button className={`a${side === 1 ? " on" : ""}`} onClick={() => setSide(1)}>{m.a.name}</button>
        <button className={`b${side === 2 ? " on" : ""}`} onClick={() => setSide(2)}>{m.b.name}</button>
      </div>
      <label className="amt"><input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} disabled={locked} aria-label="Amount in SOL" /><span>SOL</span></label>
      <div className="chips">{["0.1", "0.5", "1"].map((v) => <button key={v} onClick={() => setAmount(v)}>{v}</button>)}<button onClick={setMax}>Max</button></div>
      <div className="kv"><span>Price now (share of pool)</span><b>{cents(side === 1 ? m.priceA : 1 - m.priceA)}</b></div>
      <div className="kv"><span>To win if {mine.name} wins</span><b>≈ {sol(est.payout, 3)} SOL</b></div>
      <div className="kv"><span>Multiplier after your bet</span><b>{mult(est.mult)}</b></div>
      <div className="kv"><span>Platform fee</span><b>{(feeBps / 100).toFixed(feeBps % 100 ? 1 : 0)}% of the pool</b></div>
      <div className="kv"><span>Tie on tasks</span><b>faster model wins</b></div>
      {wallet.publicKey && <div className="kv"><span>Wallet balance</span><b>{balance === null ? "…" : `${sol(balance, 3)} SOL`}</b></div>}
      <button className={`cta ${side === 1 ? "a" : "b"}`} onClick={go} disabled={busy || locked}>
        {locked ? "Betting closed" : busy ? "Confirm in wallet…" : wallet.connected ? `Back ${mine.name}` : "Connect wallet to bet"}
      </button>
      {err && <div className="err">{err}</div>}
      <p className="note">Winners share everything the losing side put in. To win = your stake × (whole pool − fee) ÷ everything on your side, so it moves until betting locks. Losing side gets 0. Paid to your wallet automatically after grading; The models only run if both sides have at least one bet; if one side is empty everyone is refunded and no model is called.</p>
    </div>
  );
}

export function Scorecard({ rounds, nameA, nameB, title, sub }: { rounds: Round[]; nameA: string; nameB: string; title: string; sub?: string }) {
  const ta = rounds.reduce((s, r) => s + r.a, 0), tb = rounds.reduce((s, r) => s + r.b, 0);
  return (
    <div className="box">
      <h3>{title}</h3>
      {sub && <p className="s">{sub}</p>}
      <div className="scroll-x">
        <table className="sc">
          <thead><tr><th>Model</th>{rounds.map((r, i) => <th key={i}>{(KIND_LABEL[r.kind] ?? r.kind).toUpperCase()}</th>)}<th>Total</th></tr></thead>
          <tbody>
            <tr><td>{nameA}</td>{rounds.map((r, i) => <td key={i}><span className={`pill ${r.a > r.b ? "a" : "d"}`}>{r.a}</span></td>)}<td className="ca">{ta}</td></tr>
            <tr><td>{nameB}</td>{rounds.map((r, i) => <td key={i}><span className={`pill ${r.b > r.a ? "b" : "d"}`}>{r.b}</span></td>)}<td className="cb">{tb}</td></tr>
            <tr><td className="mut" style={{ fontWeight: 500 }}>Tasks</td>{rounds.map((r, i) => <td key={i} className="mut" style={{ fontWeight: 500 }}>of {r.n}</td>)}<td className={ta > tb ? "ca" : tb > ta ? "cb" : "mut"}>{ta > tb ? "A wins" : tb > ta ? "B wins" : "Draw"}</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function DuelRow({ m }: { m: Market }) {
  return (
    <Link to={`/duel/${m.id}`} className="u">
      <span className="k">{timeLocal(m.lockTs)}</span>
      <span>
        <span className="nm">{m.a.name}<em>vs</em>{m.b.name}</span>
        <div className="bar"><i style={{ width: `${m.pool ? (m.a.total / m.pool) * 100 : 50}%` }} /><u /></div>
      </span>
      <span className="pt">{mult(m.a.mult)} / {mult(m.b.mult)}<small>{amt(m, m.pool, 1)}</small></span>
    </Link>
  );
}

export function DuelCard({ m }: { m: Market }) {
  const done = m.phase === "settled" || m.phase === "void";
  return (
    <Link to={`/duel/${m.id}`} className="card">
      <div className="top"><span>{m.duration} min · #{String(m.id).padStart(4, "0")} · {amt(m, m.pool, 1)}</span><PhaseBadge m={m} /></div>
      <div className="names"><b className="ca">{m.a.name}</b><em>vs</em><b className="cb">{m.b.name}</b></div>
      <div className="bar"><i style={{ width: `${m.pool ? (m.a.total / m.pool) * 100 : 50}%` }} /><u /></div>
      <div className="ods">
        <span className="ca">{done ? `${m.a.score} solved` : cents(m.priceA)}</span>
        <span className="mut">{m.phase === "open" ? <Countdown to={m.lockTs} /> : done ? timeLocal(m.settledTs) : "grading"}</span>
        <span className="cb">{done ? `${m.b.score} solved` : cents(1 - m.priceA)}</span>
      </div>
    </Link>
  );
}

export function StatsStrip({ s }: { s: Stats }) {
  return (
    <section className="strip">
      <div><b>{sol(s.todayPool, 1)} SOL</b><span>in today's pools</span></div>
      <div><b>{s.walletsToday.toLocaleString()}</b><span>wallets betting today</span></div>
      <div><b>{s.settled.toLocaleString()}</b><span>duels settled, all re-checkable</span></div>
      <div><b>{(s.feeBps / 100).toFixed(s.feeBps % 100 ? 1 : 0)}%</b><span>flat fee, nothing hidden</span></div>
    </section>
  );
}

/** Share of the pool on A over time. */
export function PoolChart({ history }: { history: { ts: number; a: number; b: number }[] }) {
  if (history.length < 2) return <p className="mut" style={{ fontSize: 14 }}>The chart starts after the first bets.</p>;
  const W = 600, H = 160;
  const t0 = history[0].ts, t1 = history[history.length - 1].ts || t0 + 1;
  const pts = history.map((h) => [((h.ts - t0) / Math.max(1, t1 - t0)) * W, H - ((h.a + h.b ? h.a / (h.a + h.b) : 0.5) * H)]);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <defs><linearGradient id="pa" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#8C74D8" stopOpacity="0.22" /><stop offset="1" stopColor="#8C74D8" stopOpacity="0" /></linearGradient></defs>
      <line x1="0" x2={W} y1={H / 2} y2={H / 2} stroke="#2b2f44" strokeDasharray="4 6" />
      <path d={`${line} L${W},${H} L0,${H} Z`} fill="url(#pa)" />
      <path d={line} fill="none" stroke="#8C74D8" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function ActivityFeed({ items, cluster }: { items: Activity[]; cluster?: string }) {
  if (!items.length) return <p className="mut" style={{ fontSize: 14 }}>No bets yet. Be the first.</p>;
  return (
    <div className="feed">
      {items.map((a) => (
        <div className="row" key={a.id}>
          <span><a className="mono" href={cluster ? explorer(cluster, "address", a.user) : undefined} target="_blank" rel="noreferrer">{short(a.user)}</a> backed <b className={a.side === 1 ? "ca" : "cb"}>{a.model}</b></span>
          <span className="mono">{amt(a, a.amount)} <small>· {ago(a.ts)}</small></span>
        </div>
      ))}
    </div>
  );
}

export function TaskList({ tasks, nameA, nameB }: { tasks: TaskRow[]; nameA: string; nameB: string }) {
  const res = (r: TaskRow["a"]) => (r ? (r.passed ? <span className="res p">PASS</span> : <span className="res f">{r.apiError ? "API" : "FAIL"}</span>) : <span className="res n">…</span>);
  return (
    <div>
      <div className="task" style={{ borderTop: 0, paddingTop: 0 }}>
        <div className="taskhead">
          <span>TASK</span><span className="kind">TYPE</span><span>TITLE</span><span className="ca" style={{ textAlign: "center" }}>{short(nameA, 7)}</span><span className="cb" style={{ textAlign: "center" }}>{short(nameB, 7)}</span>
        </div>
      </div>
      {tasks.map((t) => (
        <details className="task" key={t.id}>
          <summary><span className="mono">{t.id}</span><span className="kind">{KIND_LABEL[t.kind]}</span><span>{t.title}</span>{res(t.a)}{res(t.b)}</summary>
          <pre>{t.prompt}</pre>
          <div className="two">
            {[t.a, t.b].map((r, i) => (
              <div key={i}>
                <p style={{ marginTop: 12, fontSize: 13 }} className={i === 0 ? "ca" : "cb"}>{i === 0 ? nameA : nameB}: {r ? `${r.detail}${r.latencyMs ? ` · ${(r.latencyMs / 1000).toFixed(1)} s` : ""}` : "waiting"}</p>
                <pre>{r ? (r.output || r.apiError || "(empty reply)") : "…"}</pre>
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

const DOT: Record<string, string> = { pass: "p", fail: "f", slow: "f", api: "n", wait: "w" };
/** The duel running right now: live score and every task lighting up as it is graded. */
export function LivePanel({ m, tasks }: { m: Market; tasks: { id: string; kind: string; title: string; a: string; b: string }[] | null }) {
  const now = useNow();
  const done = m.phase === "settled" || m.phase === "void";
  const graded = tasks ? tasks.filter((t) => t.a !== "wait" && t.b !== "wait").length : 0;
  const won = m.winner === 1 ? m.a.name : m.winner === 2 ? m.b.name : null;
  return (
    <div className="box live">
      <div className="liveh">
        <span className={`badge ${done ? (m.phase === "void" ? "void" : "settled") : "grading"}`}>{!done && <i className="dot" />}{done ? (m.phase === "void" ? "Refunded" : "Final") : "Live now"}</span>
        <span className="mut mono">{done ? `#${String(m.id).padStart(4, "0")}` : <>result by {timeLocal(m.endsTs)} · <Countdown to={m.endsTs} /></>}</span>
      </div>
      <div className="livescore">
        <div><small className="ca">{m.a.org}</small><b>{m.a.name}</b></div>
        <div className="disp big"><span className="ca">{m.a.score}</span><em>–</em><span className="cb">{m.b.score}</span></div>
        <div style={{ textAlign: "right" }}><small className="cb">{m.b.org}</small><b>{m.b.name}</b></div>
      </div>
      {tasks && (
        <div className="dots2">
          {[1, 2].map((side) => (
            <div key={side} className="dotrow">
              {tasks.map((t) => <i key={t.id} title={`${t.id} ${t.title}: ${side === 1 ? t.a : t.b}`} className={`td ${DOT[side === 1 ? t.a : t.b]} ${side === 1 ? "sa" : "sb"}`} />)}
            </div>
          ))}
        </div>
      )}
      <p className="s" style={{ margin: "12px 0 0" }}>
        {done ? (won ? <><b className={m.winner === 1 ? "ca" : "cb"}>{won}</b> won{m.a.score === m.b.score ? " on speed" : ""} · winners paid automatically</> : "Tie or one-sided pool: everyone refunded")
          : <>{graded}/{m.taskCount} tasks graded · same tasks, same moment, graded by code{now > m.endsTs ? " · settling" : ""}</>}
        {" · "}<Link to={`/duel/${m.id}`} className="cb">watch every answer →</Link>
      </p>
    </div>
  );
}

export function ResultsRibbon({ results }: { results: { id: number; a: string; b: string; winner: number; scoreA: number; scoreB: number }[] }) {
  if (!results.length) return null;
  return (
    <div className="ribbon">
      <span className="mut">Past results</span>
      <div>{results.slice(0, 30).reverse().map((r) => <Link key={r.id} to={`/duel/${r.id}`} title={`#${r.id} ${r.a} ${r.scoreA}–${r.scoreB} ${r.b}`} className={`rd ${r.winner === 1 ? "a" : r.winner === 2 ? "b" : "n"}`} />)}</div>
      <span className="mut" style={{ fontSize: 12 }}><i className="rd a" /> purple won <i className="rd b" /> green won <i className="rd n" /> refunded</span>
    </div>
  );
}
