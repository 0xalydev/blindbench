import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { bump, get, type RewardsView } from "../lib/api";
import { useToast } from "../lib/ctx";
import { clearRef, joinReferral, savedRef } from "../lib/sign";
import { short } from "../lib/format";

/** Bar shown once to a visitor who arrived with ?ref=<wallet>: one free signature links the referrer. */
export function ReferralJoin() {
  const wallet = useWallet();
  const toast = useToast();
  const me = wallet.publicKey?.toBase58();
  const [ref, setRef] = useState<string | null>(() => savedRef());
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setShow(false);
    if (!me || !ref) return;
    if (ref === me) { clearRef(); setRef(null); return; }
    get<RewardsView>(`/rewards/${me}`).then((v) => {
      if (v.canJoin && !v.referrer) setShow(true);
      else { clearRef(); setRef(null); }
    }).catch(() => {});
  }, [me, ref]);
  if (!show || !ref) return null;
  const done = () => { clearRef(); setRef(null); setShow(false); };
  async function join() {
    setBusy(true);
    try { await joinReferral(wallet, ref!); toast("Referral linked. Thanks for joining!"); bump(); done(); }
    catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  }
  return (
    <div className="refbar">
      <div className="wrap refbar-in">
        <span>You were invited by <b className="mono">{short(ref)}</b>. Link them to your wallet with one free signature: it gives them part of the platform fee and changes nothing for you.</span>
        <span className="refbtns"><button className="btn-sm" disabled={busy} onClick={join}>{busy ? "Signing…" : "Link referral"}</button><button className="mut" onClick={done}>No thanks</button></span>
      </div>
    </div>
  );
}

/** "Invite friends" box on My bets: the wallet's own referral link plus what it has earned. */
export function InviteBox({ me }: { me: string }) {
  const toast = useToast();
  const [v, setV] = useState<RewardsView | null>(null);
  useEffect(() => { get<RewardsView>(`/rewards/${me}`).then(setV).catch(() => setV(null)); }, [me]);
  if (!v || !v.config.enabled) return null;
  const link = `${window.location.origin}/?ref=${me}`;
  const r = v.config.referral;
  const copy = () => navigator.clipboard.writeText(link).then(() => toast("Invite link copied")).catch(() => toast("Could not copy, select the link instead", true));
  const lam = (n: number) => (n / 1e9).toFixed(4);
  return (
    <section className="box section invite">
      <h3>Invite friends</h3>
      <p className="s">Share your link. You get {r.directPct}% of the platform fee on their bets for {r.windowDays} days, and {r.indirectPct}% on the people they invite. Paid to this wallet once a day.</p>
      <div className="invite-row"><input className="mono" readOnly value={link} onFocus={(e) => e.currentTarget.select()} /><button className="btn-sm" onClick={copy}>Copy link</button></div>
      {!v.referrerEligible && <p className="mut" style={{ fontSize: 13, marginTop: 10 }}>Earning starts after {r.minReferrerVolumeSol} SOL of your own settled bets (you have {lam(v.lifetimeVolume)} SOL). Your link works now, friends are linked to you either way.</p>}
      <div className="kv"><span>People invited</span><b>{v.referrals.length}{v.indirectCount ? ` (+${v.indirectCount} indirect)` : ""}</b></div>
      <div className="kv"><span>Earned</span><b>{lam(v.earned.ref1 + v.earned.ref2)} SOL</b></div>
      <div className="kv"><span>Paid / waiting</span><b>{lam(v.paid)} / {lam(v.pending)} SOL</b></div>
    </section>
  );
}
