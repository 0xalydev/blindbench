import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { bump, useLive, type Activity, type CommentRow, type Holder, type Market, type SeriesItem } from "../lib/api";
import { useToast } from "../lib/ctx";
import { explorer } from "../lib/chain";
import { postComment } from "../lib/sign";
import { ago, amt, short, sol, timeLocal } from "../lib/format";
import { ActivityFeed } from "./fight";

/** "11:49–11:54 PM" instead of "11:49 PM–11:54 PM" when both ends share AM/PM. */
function range(a: number, b: number) {
  const s = timeLocal(a), e = timeLocal(b);
  const pa = s.match(/\s?[AP]M$/i)?.[0], pe = e.match(/\s?[AP]M$/i)?.[0];
  return pa && pa === pe ? `${s.slice(0, -pa.length)}–${e}` : `${s}–${e}`;
}

/** Previous / next windows of the same lane, like Polymarket's time-range bar on 5-minute markets. */
export function SeriesNav({ items, current }: { items: SeriesItem[]; current: number }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>(".sitem.on");
    if (el && strip.current) strip.current.scrollLeft = el.offsetLeft - strip.current.offsetLeft - (strip.current.clientWidth - el.offsetWidth) / 2;
  }, [current, items.length]);
  if (items.length < 2) return null;
  const i = items.findIndex((x) => x.id === current);
  const prev = items[i - 1], next = items[i + 1];
  return (
    <div className="series">
      {prev ? <Link className="snav" to={`/duel/${prev.id}`} aria-label="Previous window">‹</Link> : <span className="snav off">‹</span>}
      <div className="sstrip" ref={strip}>
        {items.map((x) => (
          <Link key={x.id} to={`/duel/${x.id}`} className={`sitem${x.id === current ? " on" : ""}`} title={x.winner ? `${x.winner} won` : x.phase}>
            <b>{range(x.lockTs, x.endsTs)}</b>
            <small className={x.phase === "open" ? "cb" : x.phase === "grading" ? "ca" : ""}>{x.phase === "open" ? "betting" : x.phase === "grading" ? "live" : x.phase === "void" ? "refunded" : x.winner ?? "settled"}</small>
          </Link>
        ))}
      </div>
      {next ? <Link className="snav" to={`/duel/${next.id}`} aria-label="Next window">›</Link> : <span className="snav off">›</span>}
    </div>
  );
}

function Holders({ list, name, cls, total, cluster, currency }: { list: Holder[]; name: string; cls: string; total: number; cluster?: string; currency?: string }) {
  return (
    <div>
      <div className="hhead"><b className={cls}>{name}</b><span>{list.length ? `top ${list.length}` : "no holders"}</span></div>
      {list.map((h, i) => (
        <div className="hrow" key={h.user}>
          <span className="mut mono">{i + 1}</span>
          <a className="mono" href={cluster ? explorer(cluster, "address", h.user) : undefined} target="_blank" rel="noreferrer">{short(h.user)}</a>
          <span className="mono">{amt({ currency }, h.amount)} <small>{total ? `${Math.round((h.amount / total) * 100)}%` : ""}</small></span>
        </div>
      ))}
    </div>
  );
}

function Comments({ m, holds }: { m: Market; holds: boolean }) {
  const wallet = useWallet();
  const modal = useWalletModal();
  const toast = useToast();
  const { data } = useLive<CommentRow[]>(`/markets/${m.id}/comments`, [m.id]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  async function send() {
    setBusy(true);
    try { await postComment(wallet, m.id, text); setText(""); bump(); }
    catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  }
  return (
    <div>
      {!wallet.publicKey ? (
        <p className="s"><button className="cb" onClick={() => modal.setVisible(true)}>Connect a wallet</button> to join the conversation. Only wallets with a bet in this duel can post.</p>
      ) : !holds ? (
        <p className="s">Only wallets holding a position in this duel can comment. Back a side to join in.</p>
      ) : (
        <div className="cbox">
          <textarea value={text} maxLength={500} rows={3} placeholder="Say something about this duel…" onChange={(e) => setText(e.target.value)} />
          <div className="crow">
            <span className="mut">{text.length}/500 · your wallet signs the text (free, no transaction)</span>
            <button className="btn-sm" disabled={busy || !text.trim()} onClick={send}>{busy ? "Signing…" : "Post"}</button>
          </div>
        </div>
      )}
      {data && !data.length && <p className="mut" style={{ fontSize: 14, marginTop: 10 }}>No comments yet.</p>}
      {data?.map((c) => (
        <div className="cmt" key={c.id}>
          <div className="ch">
            <span className="mono">{short(c.user)}</span>
            {c.holdA > 0 && <span className="pill a">{sol(c.holdA, 2)} on {m.a.name}</span>}
            {c.holdB > 0 && <span className="pill b">{sol(c.holdB, 2)} on {m.b.name}</span>}
            <small>{ago(c.ts)}</small>
          </div>
          <p>{c.body}</p>
        </div>
      ))}
    </div>
  );
}

export function MarketTabs({ m, activity, holders, commentCount, holds, cluster }: { m: Market; activity: Activity[]; holders: { a: Holder[]; b: Holder[] }; commentCount: number; holds: boolean; cluster?: string }) {
  const [tab, setTab] = useState<"activity" | "holders" | "comments">("activity");
  return (
    <div className="box section">
      <div className="mtabs">
        <button className={tab === "activity" ? "on" : ""} onClick={() => setTab("activity")}>Activity</button>
        <button className={tab === "holders" ? "on" : ""} onClick={() => setTab("holders")}>Top holders</button>
        <button className={tab === "comments" ? "on" : ""} onClick={() => setTab("comments")}>Comments{commentCount ? ` (${commentCount})` : ""}</button>
      </div>
      {tab === "activity" && <><p className="s">{m.a.bettors + m.b.bettors} wallets · {amt(m, m.pool)}</p><ActivityFeed items={activity} cluster={cluster} /></>}
      {tab === "holders" && <div className="holders"><Holders list={holders.a} name={m.a.name} cls="ca" total={m.a.total} cluster={cluster} currency={m.currency} /><Holders list={holders.b} name={m.b.name} cls="cb" total={m.b.total} cluster={cluster} currency={m.currency} /></div>}
      {tab === "comments" && <Comments m={m} holds={holds} />}
    </div>
  );
}
