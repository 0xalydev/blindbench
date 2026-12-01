import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { useConfig } from "../lib/ctx";
import { DOCS, GROUPS, type Ctx } from "./docs/content";

export function Docs() {
  const { slug } = useParams();
  const cfg = useConfig();
  const loc = useLocation();
  const [q, setQ] = useState("");
  const [menu, setMenu] = useState(false);
  const [toc, setToc] = useState<{ id: string; text: string }[]>([]);
  const art = useRef<HTMLElement>(null);
  const idx = DOCS.findIndex((d) => d.slug === (slug ?? "introduction"));
  const page = DOCS[idx];

  const ctx: Ctx = {
    cfg,
    fee: cfg ? String(+(cfg.feeBps / 100).toFixed(2)) : "3",
    minBet: cfg ? String(cfg.minBet / 1e9) : "0.01",
    pool: cfg?.pool ?? "",
    treasury: cfg?.treasury ?? "",
    cluster: cfg?.cluster ?? "",
  };
  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return null;
    return DOCS.filter((d) => `${d.title} ${d.summary} ${d.keywords} ${d.group}`.toLowerCase().includes(s));
  }, [q]);

  useEffect(() => {
    setMenu(false);
    const t = setTimeout(() => {
      const hs = art.current ? Array.from(art.current.querySelectorAll("h2[id]")) : [];
      setToc(hs.map((h) => ({ id: h.id, text: (h.textContent ?? "").replace(/^#/, "") })));
      if (loc.hash) document.getElementById(loc.hash.slice(1))?.scrollIntoView();
      else window.scrollTo(0, 0);
    }, 30);
    return () => clearTimeout(t);
  }, [slug, loc.hash, cfg]);

  if (!page) return <Navigate to="/docs/introduction" replace />;
  const prev = DOCS[idx - 1], next = DOCS[idx + 1];
  return (
    <div className="wrap dlayout">
      <button className="dmenu" onClick={() => setMenu((m) => !m)}>{menu ? "Close menu" : `☰ ${page.group} / ${page.title}`}</button>
      <aside className={`dside${menu ? " open" : ""}`}>
        <div className="dsearch"><input placeholder="Search docs" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {results ? (
          <div className="dgroup">
            <span>{results.length} result{results.length === 1 ? "" : "s"}</span>
            {results.map((d) => <Link key={d.slug} to={`/docs/${d.slug}`} onClick={() => setQ("")} className={d.slug === page.slug ? "on" : ""}>{d.title}<small>{d.summary}</small></Link>)}
          </div>
        ) : GROUPS.map((g) => (
          <div key={g} className="dgroup">
            <span>{g}</span>
            {DOCS.filter((d) => d.group === g).map((d) => <Link key={d.slug} to={`/docs/${d.slug}`} className={d.slug === page.slug ? "on" : ""}>{d.title}</Link>)}
          </div>
        ))}
      </aside>
      <article ref={art} className="dart">
        <div className="crumbs"><Link to="/docs/introduction">Docs</Link> / {page.group}</div>
        <h1>{page.title}</h1>
        <p className="dsum">{page.summary}</p>
        <div className="dbody">{page.body(ctx)}</div>
        <nav className="pn">
          {prev ? <Link to={`/docs/${prev.slug}`}><small>Previous</small>{prev.title}</Link> : <span />}
          {next ? <Link to={`/docs/${next.slug}`} className="nx"><small>Next</small>{next.title}</Link> : <span />}
        </nav>
      </article>
      <aside className="dtoc">
        {toc.length > 0 && <><span>On this page</span>{toc.map((t) => <a key={t.id} href={`#${t.id}`}>{t.text}</a>)}</>}
      </aside>
    </div>
  );
}
