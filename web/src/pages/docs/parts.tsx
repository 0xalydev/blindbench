import { useState, type ReactNode } from "react";

export function H2({ id, children }: { id: string; children: ReactNode }) {
  return <h2 id={id}><a href={`#${id}`} className="anchor">#</a>{children}</h2>;
}

export function Callout({ type = "note", title, children }: { type?: "note" | "tip" | "warn"; title?: string; children: ReactNode }) {
  return (
    <div className={`callout ${type}`}>
      <b>{title ?? { note: "Note", tip: "Tip", warn: "Important" }[type]}</b>
      <div>{children}</div>
    </div>
  );
}

export function Code({ lang, children }: { lang?: string; children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="codeblock">
      <div className="codehead"><span>{lang ?? ""}</span><button onClick={() => { navigator.clipboard?.writeText(children).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>{copied ? "Copied" : "Copy"}</button></div>
      <pre><code>{children}</code></pre>
    </div>
  );
}

export function Steps({ items }: { items: { title: string; body: ReactNode }[] }) {
  return (
    <ol className="steps">
      {items.map((s, i) => <li key={i}><span className="n">{i + 1}</span><div><b>{s.title}</b><div>{s.body}</div></div></li>)}
    </ol>
  );
}

export function Table({ head, rows }: { head: ReactNode[]; rows: ReactNode[][] }) {
  return (
    <div className="scroll-x">
      <table className="dtable">
        <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}
