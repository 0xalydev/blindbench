import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { ConnectionProvider, WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import type { WalletError } from "@solana/wallet-adapter-base";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { connection } from "./lib/chain";
import { ConfigProvider, ToastProvider, useConfig, useToast } from "./lib/ctx";
import { Home } from "./pages/Home";
import { Markets } from "./pages/Markets";
import { MarketPage } from "./pages/Market";
import { Portfolio } from "./pages/Portfolio";
import { Records } from "./pages/Records";
import { Leaderboard } from "./pages/Leaderboard";
import { Results } from "./pages/Results";
import { Verify } from "./pages/Verify";
import { Docs } from "./pages/Docs";
import { ModelPage } from "./pages/Model";
import { Treasury } from "./pages/Treasury";
import { Weekly, WeeklyPage } from "./pages/Weekly";
import { ReferralJoin } from "./components/referral";

const NAV = [
  ["/", "Fight card"], ["/markets", "Markets"], ["/weekly", "Weekly"], ["/records", "Records"], ["/leaderboard", "Leaderboard"], ["/results", "Results"], ["/portfolio", "My bets"], ["/treasury", "Treasury"], ["/docs", "Docs"],
] as const;

function Header() {
  const cfg = useConfig();
  const toast = useToast();
  const { wallets: found, connected } = useWallet();
  useEffect(() => {
    const f = (e: Event) => toast(`Wallet: ${(e as CustomEvent).detail}`, true);
    window.addEventListener("bb-wallet-error", f);
    return () => window.removeEventListener("bb-wallet-error", f);
  }, [toast]);
  // a phone browser has no wallet extension: open this page inside the Phantom app instead
  const isPhone = typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const noWallet = isPhone && !connected && !found.some((w) => w.readyState === "Installed");
  const phantomLink = `https://phantom.app/ul/browse/${encodeURIComponent(window.location.href)}?ref=${encodeURIComponent(window.location.origin)}`;
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => { const f = () => setScrolled(window.scrollY > 8); window.addEventListener("scroll", f); return () => window.removeEventListener("scroll", f); }, []);
  useEffect(() => setOpen(false), [loc.pathname]);
  const ca = cfg?.tokenCa?.trim();
  const copyCa = () => {
    if (!ca) return;
    navigator.clipboard?.writeText(ca).then(() => toast("CA copied to clipboard")).catch(() => toast(ca));
  };
  return (
    <header className={`hdr${scrolled ? " scrolled" : ""}`}>
      <div className="wrap hdr-in">
        <Link to="/" className="logo" aria-label="Blindbench home"><LogoMark size={30} />blindbench</Link>
        <nav className="nav">{NAV.map(([to, label]) => <NavLink key={to} to={to} end={to === "/"} className={({ isActive }) => (isActive ? "on" : "")}>{label}</NavLink>)}</nav>
        <div className="hdr-right">
          {ca && <button type="button" className="capill" onClick={copyCa} title={ca}>CA: {ca.length > 10 ? `${ca.slice(0, 4)}…${ca.slice(-4)}` : ca}</button>}
          {cfg && cfg.cluster !== "mainnet-beta" && <span className="netpill">{cfg.cluster}</span>}
          {noWallet ? <a className="btn-sm" href={phantomLink}>Open in Phantom</a> : <WalletMultiButton />}
          <button className="burger" aria-label="Menu" onClick={() => setOpen((o) => !o)}><span /><span /><span /></button>
        </div>
      </div>
      <div className={`mnav${open ? " open" : ""}`}>{NAV.map(([to, label]) => <Link key={to} to={to}>{label}</Link>)}</div>
    </header>
  );
}

/** The Blindbench mark: a bold lowercase b whose counter is a closed eye. Uses the current text colour. */
export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" style={{ display: "block", flex: "none" }}>
      <defs>
        <mask id="bb-mark-slit" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
          <rect width="100" height="100" fill="#fff" />
          <rect x="38" y="58.5" width="38" height="9" rx="4.5" fill="#000" />
        </mask>
      </defs>
      <g mask="url(#bb-mark-slit)" fill="currentColor">
        <rect x="12" y="4" width="22" height="92" />
        <circle cx="57" cy="63" r="33" />
      </g>
    </svg>
  );
}

function Footer() {
  const cfg = useConfig();
  return (
    <footer>
      <div className="wrap">
        <span>Blindbench · sealed AI model duels on Solana · {cfg ? `${(cfg.feeBps / 100).toFixed(cfg.feeBps % 100 ? 1 : 0)}% flat fee` : ""}</span>
        <span style={{ display: "flex", gap: 18, flexWrap: "wrap" }}><Link to="/docs/how-it-works">How it works</Link><Link to="/docs/models">Models</Link><Link to="/docs/api">API</Link><Link to="/results">Results</Link><Link to="/docs/verify">Verify a duel</Link><a href="https://x.com/Aly0xDev" target="_blank" rel="noreferrer">X (@Aly0xDev)</a></span>
      </div>
    </footer>
  );
}

function NotFound() {
  return <div className="wrap"><div className="empty" style={{ marginTop: 60 }}><b>Nothing here</b><Link to="/" className="cb">Back to the fight card</Link></div></div>;
}

export function App() {
  // Wallets announce themselves through the Wallet Standard (Phantom, Solflare, Backpack, ...). Adding the old
  // Phantom/Solflare adapters on top made a second, legacy entry that could hang on "connect" with nothing shown.
  const wallets = useMemo(() => [], []);
  const onWalletError = useCallback((e: WalletError) => {
    console.error("wallet:", e);
    window.dispatchEvent(new CustomEvent("bb-wallet-error", { detail: e?.message || e?.name || "Wallet could not connect" }));
  }, []);
  const loc = useLocation();
  useEffect(() => { if (!loc.hash) window.scrollTo(0, 0); }, [loc.pathname, loc.hash]);
  return (
    <ConnectionProvider endpoint={connection.rpcEndpoint} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={wallets} autoConnect onError={onWalletError}>
        <WalletModalProvider>
          <ConfigProvider>
            <ToastProvider>
              <Header />
              <ReferralJoin />
              <main>
                <Routes>
                  <Route path="/" element={<Home />} />
                  <Route path="/markets" element={<Markets />} />
                  <Route path="/duel/:id" element={<MarketPage />} />
                  <Route path="/portfolio" element={<Portfolio />} />
                  <Route path="/records" element={<Records />} />
                  <Route path="/leaderboard" element={<Leaderboard />} />
                  <Route path="/results" element={<Results />} />
                  <Route path="/verify/:id" element={<Verify />} />
                  <Route path="/model/:key" element={<ModelPage />} />
                  <Route path="/treasury" element={<Treasury />} />
                  <Route path="/weekly" element={<Weekly />} />
                  <Route path="/weekly/:id" element={<WeeklyPage />} />
                  <Route path="/docs" element={<Docs />} />
                  <Route path="/docs/:slug" element={<Docs />} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
              </main>
              <Footer />
            </ToastProvider>
          </ConfigProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
