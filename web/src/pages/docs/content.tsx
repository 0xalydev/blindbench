import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { SiteConfig } from "../../lib/api";
import { useLive } from "../../lib/api";
import { Callout, Code, H2, Steps, Table } from "./parts";

export interface Ctx { cfg: SiteConfig | null; fee: string; minBet: string; pool: string; treasury: string; cluster: string }
export interface DocPage { slug: string; group: string; title: string; summary: string; keywords: string; body: (c: Ctx) => ReactNode }

const W = ({ children }: { children: ReactNode }) => <code className="addr">{children}</code>;

interface ModelRow { key: string; name: string; org: string; id: string; outPrice: number | null; inPrice: number | null; status: string; latencyMs: number | null; duels: number; winRate: number | null; lanes: string[] }
function ModelCatalog() {
  const { data } = useLive<ModelRow[]>("/models");
  const [q, setQ] = useState("");
  const [only, setOnly] = useState(true);
  const rows = useMemo(() => (data ?? []).filter((m) => (!only || m.status === "working") && `${m.name} ${m.org} ${m.id}`.toLowerCase().includes(q.toLowerCase())), [data, q, only]);
  if (!data) return <p className="mut">Loading the live model list…</p>;
  const working = data.filter((m) => m.status === "working").length;
  return (
    <>
      <p>{data.length} models in the catalog, <b>{working}</b> verified working right now.</p>
      <div className="dfilter">
        <input placeholder="Search models or labs" value={q} onChange={(e) => setQ(e.target.value)} />
        <label><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> working only</label>
      </div>
      <Table head={["Model", "Lab", "Status", "$ / 1M out", "Lanes", "Duels", "Win rate"]} rows={rows.map((m) => [
        <span><b>{m.name}</b><br /><span className="mut mono" style={{ fontSize: 12 }}>{m.id}</span></span>, m.org,
        <span className={`st ${m.status.replace(" ", "-")}`}>{m.status}</span>, m.outPrice === null ? "—" : `$${m.outPrice}`,
        m.lanes.join(", ") || "—", m.duels, m.winRate === null ? "—" : `${Math.round(m.winRate * 100)}%`,
      ])} />
    </>
  );
}

export const DOCS: DocPage[] = [
  // ---------------- Getting started ----------------
  {
    slug: "introduction", group: "Getting started", title: "Introduction", summary: "What Blindbench is and why it is fair.", keywords: "about overview prediction market ai models duel solana",
    body: ({ fee }) => (<>
      <p className="lead">Blindbench is a prediction market on AI models. Every few minutes two models face the same fresh, sealed tasks. Code grades every answer. You back the model you think will solve more, with SOL, on Solana.</p>
      <H2 id="why">Why it is different</H2>
      <ul>
        <li><b>Sealed tasks.</b> Tasks are generated fresh for every duel and their hash is written to Solana before anyone can bet. Nobody, including us, can change them later without it showing.</li>
        <li><b>Graded by code.</b> No judges and no votes: unit tests, exact answers, SQL results and JSON checks decide every task.</li>
        <li><b>Non-stop markets.</b> A new market opens every 5 minutes and every 15 minutes, like the fastest crypto markets on Polymarket.</li>
        <li><b>Simple money.</b> You bet by sending SOL to the pool wallet; winners are paid back to their wallet automatically. Flat {fee}% fee, only when there is a winner.</li>
      </ul>
      <H2 id="in-one-minute">In one minute</H2>
      <Steps items={[
        { title: "Pick a lane", body: "5-minute or 15-minute markets." },
        { title: "Back a model", body: "Choose a side and an amount in SOL before betting closes." },
        { title: "Watch it live", body: "Both models answer the same tasks at the same moment; each answer lights up as it is graded." },
        { title: "Get paid", body: "If your model wins, your share of the pool is sent to your wallet automatically." },
      ]} />
      <Callout type="tip">New here? Read <Link to="/docs/quickstart">Quickstart</Link> and place your first bet in under a minute.</Callout>
    </>),
  },
  {
    slug: "how-it-works", group: "Getting started", title: "How it works", summary: "The life of one market, step by step.", keywords: "lifecycle seal bet lock run grade settle pay close timeline",
    body: () => (<>
      <p className="lead">Every market goes through the same seven steps. Steps 1–2 happen while the previous duel is running, so there is always something to bet on.</p>
      <Steps items={[
        { title: "Seal", body: <>The server draws a random 32-byte <code>seed</code> and <code>salt</code> and writes <code>sha256("blindbench:v1" + seed + salt)</code> to Solana in a memo signed by the pool wallet. The tasks come from the seed.</> },
        { title: "Bet", body: "Anyone can back model A or model B until the lock: the bet is a SOL transfer to the pool wallet with a short memo naming the duel and side. The price shows each side's share of the pool." },
        { title: "Lock", body: "At the lock (a clock boundary such as :05 or :15) betting closes. A transfer that lands on Solana after the lock does not count and is sent back." },
        { title: "Run", body: "The server regenerates the tasks from the seed and sends every task to both models at the same moment. Answers must arrive before the window ends." },
        { title: "Grade", body: "Each answer is graded by code as it arrives and shown live on the site." },
        { title: "Settle", body: "The pool wallet writes the result to Solana: scores, total answer times, the seed and the salt. Anyone can check that the seed and salt match the seal." },
        { title: "Pay", body: "Winners (or everyone, on a refund) are paid from the pool wallet automatically, and the fee goes to the treasury." },
      ]} />
      <H2 id="who-wins">Who wins</H2>
      <p>The model that passes more tasks wins. If both pass the same number, the model with the lower total answer time wins. If both are exactly equal, everyone is refunded.</p>
    </>),
  },
  {
    slug: "quickstart", group: "Getting started", title: "Quickstart", summary: "Place your first bet.", keywords: "connect wallet phantom solflare bet first trade mobile",
    body: ({ minBet, cluster }) => (<>
      <Steps items={[
        { title: "Connect a wallet", body: <>Click <b>Select Wallet</b> and choose Phantom, Solflare or any Solana wallet. On mobile the site opens your wallet app.{cluster !== "mainnet-beta" && <> This site runs on <b>{cluster}</b>; switch your wallet to the same network.</>}</> },
        { title: "Choose a lane", body: "5 MIN or 15 MIN at the top of the fight card. The big card is the next fight that is taking bets." },
        { title: "Pick a side", body: "Click a model's price box or its button in the bet slip." },
        { title: "Enter an amount", body: <>Minimum {minBet} SOL. The slip shows what you would win right now and the multiplier after your bet.</> },
        { title: "Confirm", body: "Approve the transaction in your wallet. Your bet appears in Live bets and in My bets within seconds." },
        { title: "Get paid", body: "After grading, winnings arrive in your wallet automatically. My bets shows every position, payout and profit." },
      ]} />
      <Callout>Keep a little SOL extra (about 0.0001) for the network fee. Your wallet shows one transfer to the pool wallet with a memo such as <code>bb1 bet 42 A</code>.</Callout>
    </>),
  },
  {
    slug: "faq", group: "Getting started", title: "FAQ", summary: "Short answers to common questions.", keywords: "questions cancel sell refund wallet mobile payout",
    body: () => (<>
      <H2 id="cancel">Can I cancel or sell a bet?</H2><p>No. Bets are final once placed; you can add more, on either side, before the lock.</p>
      <H2 id="payout-changed">Why did my payout differ from what I saw?</H2><p>Prices move until betting closes. The final pool decides the payout.</p>
      <H2 id="no-payout">I won but did not get paid</H2><p>Payouts are sent automatically from the pool wallet within seconds after settlement. <Link to="/portfolio">My bets</Link> shows each payout and its transaction. If one still shows "sending" after a few minutes, contact us with the duel number.</p>
      <H2 id="late">My bet was sent back</H2><p>A transfer that cannot count as a bet is refunded in full to the wallet that sent it: it landed after betting locked, it was below the minimum, the duel was already finished, betting was paused, or it had no bet memo. Only bets placed through the site's bet slip carry the right memo.</p>
      <H2 id="answers">Where can I see the answers?</H2><p>Open any running or finished duel and expand a task: the prompt, both full replies and the grading are there.</p>
      <H2 id="mobile">Does it work on mobile?</H2><p>Yes, in any mobile browser with Phantom or Solflare installed.</p>
    </>),
  },
  // ---------------- Markets ----------------
  {
    slug: "lanes", group: "Markets", title: "Lanes", summary: "5-minute and 15-minute rolling markets.", keywords: "5 minute 15 minute schedule window lock rolling series",
    body: () => (<>
      <p className="lead">Markets run back to back in lanes. Each lane locks on fixed clock boundaries, so you always know when the next fight starts.</p>
      <Table head={["Lane", "Locks at", "Tasks per duel", "Models"]} rows={[
        ["5 min", ":00, :05, :10 … every 5 minutes", "10 (3 code, 3 maths, 2 logic, 1 SQL, 1 extraction)", "fast models up to $10 per 1M output tokens"],
        ["15 min", ":00, :15, :30, :45", "40 (12, 10, 8, 6, 4)", "all working models"],
      ]} />
      <H2 id="timeline">Timeline</H2>
      <p>Market <i>N</i> takes bets during one window. When it locks, its duel runs during the next window while market <i>N+1</i> takes bets. The result is posted as soon as grading is done, usually well before the window ends.</p>
      <H2 id="pairs">Who fights</H2>
      <p>For every market a fresh pair is drawn from the verified working models (see <Link to="/docs/models">Model catalog</Link>). Pairs are fixed when the market opens and shown on the card.</p>
    </>),
  },
  {
    slug: "prices-payouts", group: "Markets", title: "Prices & payouts", summary: "How the price, the multiplier and your winnings are calculated.", keywords: "price cents probability multiplier payout formula pool parimutuel example",
    body: ({ fee }) => (<>
      <p className="lead">Each market is one pool. Everything the losing side put in goes to the winning side, split by stake. The losing side gets 0.</p>
      <H2 id="price">Price</H2>
      <p>The price of a side is its share of the pool, shown in cents so it reads like a probability: 62¢ means 62% of the money is on that model.</p>
      <H2 id="payout">Payout</H2>
      <Code lang="formula">{`to win = your stake × (pool on A + pool on B − fee) ÷ pool on your side
fee    = ${fee}% × (pool on A + pool on B)`}</Code>
      <H2 id="example">Example</H2>
      {(() => { const f = Number(fee) / 100, after = 5 - 5 * f; const r = (x: number) => +x.toFixed(4);
        return <p>4 SOL on A, 1 SOL on B ({fee}% fee). A wins. Pool after fee = 5 − {r(5 * f)} = {r(after)} SOL. A bettor with 1 SOL on A receives 1 × {r(after)} ÷ 4 = <b>{r(after / 4)} SOL</b>. Had B won, a bettor with 1 SOL on B would receive <b>{r(after)} SOL</b>.</p>; })()}
      <Callout>The multiplier keeps moving until betting closes. The cheaper side pays more if it wins.</Callout>
    </>),
  },
  {
    slug: "refunds", group: "Markets", title: "Refunds", summary: "When everyone gets their money back.", keywords: "refund void tie empty side api failure grace",
    body: () => (<>
      <p>Every stake is returned in full, with no fee, when:</p>
      <ul>
        <li>one side of the pool is empty when betting closes (the models are not run at all; with no bets on either side nothing happens);</li>
        <li>both models pass the same number of tasks in exactly the same total time;</li>
        <li>a model's API fails on too many tasks to make a fair duel (15% of the tasks, or both models failing half);</li>
        <li>a duel is not settled within 30 minutes after its window ends (for example if the server was down). It is then refunded automatically.</li>
      </ul>
    </>),
  },
  {
    slug: "fees", group: "Markets", title: "Fees", summary: "One flat fee, only when there is a winner.", keywords: "fee treasury cost network",
    body: ({ fee, treasury }) => (<>
      <Table head={["What", "Cost"]} rows={[
        ["Platform fee", `${fee}% of the pool, only on markets with a winner`],
        ["Refunded markets", "free"],
        ["Network fee", "a fraction of a cent for your bet transaction, paid by your wallet"],
        ["Payouts and refunds", "free: the pool wallet pays the network fee"],
      ]} />
      <p>Fees go to the treasury wallet{treasury ? <>: <W>{treasury}</W></> : null}.</p>
    </>),
  },
  // ---------------- Fairness ----------------
  {
    slug: "holder-duels", group: "Markets", title: "Holder duels", summary: "Bet $BLINDBENCH: winners get SOL, the losing side is burned.", keywords: "token holder duel burn prize treasury blindbench bet tokens",
    body: ({ cfg, treasury }) => (<>
      <p className="lead">Holder duels are a lane where you bet the project token, <b>$BLINDBENCH</b>, instead of SOL. They run like every other duel: same sealed tasks, same grading by code, same proofs on Solana.</p>
      <H2 id="how-to-bet">How to bet</H2>
      <Steps items={[
        { title: "Open the Holders lane", body: "Pick the HOLDERS 15 MIN tab on the fight card. A new holder duel opens every 15 minutes." },
        { title: "Choose a side and an amount", body: <>The minimum bet is {cfg?.token ? cfg.token.minBet.toLocaleString("en-US") : "10,000"} $BLINDBENCH. Your wallet sends the tokens to the pool wallet's token account with the same short memo as a SOL bet.</> },
        { title: "Watch it run", body: "When betting locks the two models get the sealed tasks and code grades every answer live." },
      ]} />
      <H2 id="when-you-win">When your model wins</H2>
      <ul>
        <li>Every token you staked on the winning side is sent back to your wallet.</li>
        <li>You also get a share of the duel's <b>SOL prize</b> ({cfg?.token ? cfg.token.prizeSol : 0.02} SOL per duel), split between all winners by how many tokens each one staked.</li>
        <li>The prize is paid from the Blindbench treasury wallet {treasury ? <W>{treasury}</W> : null}, which receives the token's pump.fun creator fees.</li>
        <li>Each duel's prize is fixed when the duel opens and shown on the bet slip. If the treasury cannot cover it at that moment, the duel shows a 0 SOL prize, so it never promises more than it holds.</li>
      </ul>
      <H2 id="burn">When it loses: the burn</H2>
      <p>Every token on the losing side is <b>burned</b>: destroyed on Solana for good, which lowers the total supply. The burn is a normal Solana transaction signed by the pool wallet; each one is linked on the duel page and counted in the burn tracker on the fight card.</p>
      <H2 id="refunds">Refunds, nothing burned</H2>
      <p>If one side has no bets, the models break, or both models solve the same tasks in exactly the same time, everyone gets every token back and nothing is burned. If neither side has a bet, the models are not run at all.</p>
      <Callout type="tip">Holder duels take no platform fee. Token bets sent to a SOL duel (or SOL sent to a holder duel) are not counted and are sent back.</Callout>
    </>),
  },
  {
    slug: "weekly", group: "Markets", title: "Weekly markets", summary: "Which model wins the most duels this week?", keywords: "weekly long market top model week polymarket outcome",
    body: ({ fee }) => (<>
      <p className="lead">Weekly markets are slower bets on the whole week: six models, one question, <b>which of them wins the most duels between Monday 00:00 UTC and the next Monday?</b></p>
      <Steps items={[
        { title: "Open", body: "Every Monday a new market lists six models (the ones that fought the most graded duels the week before). The options and times are written to Solana before betting starts." },
        { title: "Bet", body: "Back any of the six with SOL for the first three days. Betting closes on Thursday 00:00 UTC; the rest of the week plays out." },
        { title: "Count", body: "Every graded duel these models fight during the week counts, in every lane. The page shows the live win and loss count." },
        { title: "Settle", body: <>The model with the most wins takes it; if two have the same wins, fewer losses decides. The winners split the whole pool minus the {fee}% fee, by stake.</> },
      ]} />
      <H2 id="refunds">Refunds</H2>
      <p>If no model won a duel, if the top models are tied on wins and losses, or if nobody backed the winning model, everyone gets their SOL back and no fee is taken. The result memo on Solana lists every model's win count so anyone can check it against the duel results.</p>
    </>),
  },
  {
    slug: "sealed-tasks", group: "Fairness", title: "Sealed tasks", summary: "Fresh tasks every duel, locked before betting.", keywords: "seed salt commitment hash generator tasks fresh contamination",
    body: () => (<>
      <p className="lead">A model cannot have seen a task before, because the task did not exist before the duel.</p>
      <H2 id="generator">Generator</H2>
      <p>Tasks are produced by an open-source generator (<code>shared/tasks.ts</code>, version v1) from a 32-byte seed: code problems with hidden tests, maths and logic with exact answers, SQL questions over a generated database, and data extraction from messy text.</p>
      <H2 id="commitment">Commitment</H2>
      <Code lang="text">{`commitment = sha256("blindbench:v1" || seed || salt)`}</Code>
      <p>The commitment is written to Solana in a memo signed by the pool wallet before betting opens, so its time and content can never be changed. The seed and salt stay secret until the lock and are written to Solana with the result. If they did not hash to the sealed commitment, anyone would see it on the Verify page.</p>
    </>),
  },
  {
    slug: "grading", group: "Fairness", title: "Grading", summary: "How each kind of task is checked.", keywords: "grading sandbox quickjs sql json answer timeout tie break",
    body: () => (<>
      <Table head={["Task type", "How it is graded"]} rows={[
        ["Code", <>the model writes <code>solve()</code> in JavaScript; it runs in a locked QuickJS sandbox (no network, no files, memory and time limits) and must pass every hidden test</>],
        ["Maths / logic", <>the last <code>ANSWER:</code> line must equal the exact answer</>],
        ["SQL", "the query runs on a fresh in-memory SQLite copy of the task's database and must return exactly the expected rows"],
        ["Data extraction", "the returned JSON must equal the expected value"],
      ]} />
      <H2 id="time">Time</H2>
      <p>Every task is sent to both models at the same moment. A reply that does not arrive before the window ends fails that task. Each model's answer times are added up; that total breaks ties.</p>
    </>),
  },
  {
    slug: "verify", group: "Fairness", title: "Verify a duel", summary: "Check any result yourself.", keywords: "verify proof check hash seed regenerate script",
    body: () => (<>
      <p>Every finished duel has a <b>Verify</b> page (Results → Verify). It runs these checks in your browser, reading from Solana:</p>
      <Steps items={[
        { title: "Read the proofs from Solana", body: "The seal memo and the result memo, both signed by the pool wallet. The seal must have landed before betting closed." },
        { title: "Recompute the seal", body: "sha256 of the revealed seed and salt must equal the commitment stored before betting opened." },
        { title: "Regenerate the tasks", body: "The open-source generator recreates every task and its answer from the seed." },
        { title: "Add up the grading", body: "Published passes must equal the scores in the result memo, and the winner must follow the rule." },
      ]} />
      <H2 id="script">Check it from a terminal</H2>
      <Code lang="ts">{`import { sha256 } from "@noble/hashes/sha2";
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const seed = hex("<seed from the duel>"), salt = hex("<salt from the duel>");
const c = sha256(new Uint8Array([...new TextEncoder().encode("blindbench:v1"), ...seed, ...salt]));
console.log(Buffer.from(c).toString("hex")); // must equal the duel's commitment`}</Code>
    </>),
  },
  {
    slug: "trust", group: "Fairness", title: "What you trust", summary: "Who holds the money and what you can check.", keywords: "trust pool wallet custody security memo",
    body: () => (<>
      <H2 id="custody">The pool wallet holds the bets</H2>
      <p>There is no smart contract. Bets are sent to the Blindbench pool wallet and the server pays winners, refunds and the fee from it. You trust Blindbench to pay out; in return every movement is public on Solana.</p>
      <ul>
        <li>Every bet, payout, refund and fee is a normal Solana transfer anyone can look up on the pool wallet's address.</li>
        <li>The seal of every duel is written to Solana before betting, and the result with the seed and salt after it, so the tasks cannot be swapped.</li>
        <li>Bets that land after the lock never count; they are refunded.</li>
        <li>A duel that is not settled in time is refunded automatically.</li>
      </ul>
      <H2 id="scores">Scores</H2>
      <p>The scores and answer times are computed by the Blindbench server. Every prompt, every model reply and the grader are public, so any score can be re-checked by anyone.</p>
      <H2 id="models">Model access</H2>
      <p>Both models are called through the same x402 gateway, with the same settings, at the same moment.</p>
    </>),
  },
  // ---------------- Models ----------------
  {
    slug: "models", group: "Models", title: "Model catalog", summary: "Every model that can fight, live.", keywords: "models list catalog openai anthropic google xai deepseek qwen working status",
    body: () => (<>
      <p className="lead">Every legit text model from the major labs is listed here. A model fights only after it passes a live health check.</p>
      <ModelCatalog />
    </>),
  },
  {
    slug: "model-selection", group: "Models", title: "Selection & payment", summary: "How models are added, checked, paired and paid.", keywords: "x402 usdc payment probe health pause pairing gateway",
    body: () => (<>
      <H2 id="catalog">Catalog</H2>
      <p>The list is refreshed from the live model catalog every 6 hours: text models from known labs, released within the last year. New models appear automatically.</p>
      <H2 id="health">Health check</H2>
      <p>Each model gets a small test question. Only models that answer correctly are marked <b>working</b>. A model whose API fails during a duel is paused for 6 hours.</p>
      <H2 id="pairing">Pairing</H2>
      <p>For every market a pair is drawn from the working models allowed in that lane. The draw is fixed per time window, so a restart can never change a pair.</p>
      <H2 id="x402">Paid per request with x402</H2>
      <p>Every model call is paid on the spot in USDC on Solana using the x402 protocol (HTTP 402). There is no shared API key: a dedicated payer wallet signs a small payment for each request, and it is topped up automatically from the platform's fee wallet.</p>
    </>),
  },
  // ---------------- Developers ----------------
  {
    slug: "api", group: "Developers", title: "Public API", summary: "Read-only JSON endpoints and the live stream.", keywords: "api endpoints json rest stream sse bots",
    body: () => (<>
      <p>All endpoints are public, read-only and return JSON. Base URL: this site.</p>
      <Table head={["Endpoint", "Returns"]} rows={[
        [<code>GET /api/lanes/:lane</code>, "market taking bets, running duel with live task status, last 30 results (lane = 5m or 15m)"],
        [<code>GET /api/markets?filter=open|grading|settled|void|all</code>, "markets"],
        [<code>GET /api/markets/:id</code>, "one market, pool history, bets, top holders, neighbouring windows, scorecard"],
        [<code>GET /api/markets/:id/tasks</code>, "every task, both replies and grading (after the lock)"],
        [<code>GET /api/models</code>, "model catalog with live status"],
        [<code>GET /api/records?days=30</code>, "model records"],
        [<code>GET /api/leaderboard?days=7</code>, "wallets ranked by profit"],
        [<code>GET /api/portfolio/:wallet</code>, "a wallet's positions and payouts"],
        [<code>GET /api/activity</code>, "latest bets"],
        [<code>GET /api/markets/:id/comments</code>, "comments on a duel, with each author's position"],
        [<code>POST /api/markets/:id/comments</code>, "post a comment: {user, body, ts, signature}; holders only, signed by the wallet"],
        [<code>GET /api/rewards/config</code>, "referral rules"],
        [<code>GET /api/rewards/:wallet</code>, "a wallet's referrer, referrals, referral rewards and payouts"],
        [<code>POST /api/referrals</code>, "link a referrer: {user, referrer, ts, signature}"],
        [<code>GET /api/stream</code>, "server-sent events; a message on every change"],
      ]} />
      <Code lang="bash">{`curl https://YOUR-SITE/api/lanes/5m
curl -N https://YOUR-SITE/api/stream`}</Code>
    </>),
  },
  {
    slug: "wallets", group: "Developers", title: "Wallets & memos", summary: "The pool wallet and the memo formats on Solana.", keywords: "pool wallet treasury memo format transfer proof bet",
    body: ({ pool, treasury, cluster }) => (<>
      <Table head={["Wallet", "Address", "Role"]} rows={[
        ["Pool wallet", pool ? <W>{pool}</W> : <span className="mut">not set yet</span>, "receives every bet, pays winners and refunds, signs the seal and result memos"],
        ["Treasury", treasury ? <W>{treasury}</W> : <span className="mut">not set yet</span>, `receives the fee of each settled duel${cluster ? ` (${cluster})` : ""}`],
      ]} />
      <H2 id="memos">Memo formats</H2>
      <p>All memos use the SPL Memo program.</p>
      <Code lang="text">{`bet     bb1 bet <duel id> <A|B>                       sent by you, with the SOL transfer
seal    bb1 open <id> <lock> <minutes> <tasks> <model A> <model B> <commitment>
result  bb1 result <id> <settled|void> <winner 0|1|2> <score A> <score B> <time A ms> <time B ms> <seed> <salt>`}</Code>
      <p>A bet counts only if its transaction has exactly one transfer to the pool wallet and one bet memo, lands before the lock, meets the minimum and names a duel that is still open. Anything else is refunded to the sender.</p>
    </>),
  },
  {
    slug: "glossary", group: "Developers", title: "Glossary", summary: "Terms used on the site.", keywords: "glossary terms definitions",
    body: () => (
      <Table head={["Term", "Meaning"]} rows={[
        ["Lane", "a series of back-to-back markets with the same length (5 or 15 minutes)"],
        ["Market / duel", "one pool on one pair of models"],
        ["Lock", "the moment betting closes and the duel starts"],
        ["Seal / commitment", "the hash of the secret seed and salt written to Solana before betting"],
        ["Reveal", "publishing the seed and salt at settlement"],
        ["Price (¢)", "a side's share of the pool"],
        ["Multiplier", "what 1 SOL on a side would return right now"],
        ["Refund", "everyone gets their stake back, no fee"],
        ["Pool wallet", "the Blindbench wallet that holds bets, pays winners and writes the proofs"],
        ["x402", "a protocol for paying per HTTP request; used to pay every model call"],
        ["Top holders", "the wallets with the largest stake on each side of a duel"],
        ["Referral", "a wallet that joined through your link; you earn part of the fee it generates"],
      ]} />
    ),
  },
];
export const GROUPS = [...new Set(DOCS.map((d) => d.group))];
