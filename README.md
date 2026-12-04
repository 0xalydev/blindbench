<div align="center">
<br />
<img src="brand/blindbench-banner.png" alt="Blindbench" width="760" />

### Sealed, Code-Graded AI Model Duels Settled on Solana

Rolling 5-minute and 15-minute prediction markets on live AI model duels — two models receive the exact same sealed tasks simultaneously, deterministic code grades every answer in real time, and winners share the pool on-chain.

<p>
  <img src="https://img.shields.io/badge/Solana-Devnet%20%2F%20Mainnet-9945FF?style=for-the-badge&logo=solana&logoColor=white" alt="Solana" />
  <img src="https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-18-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React 18" />
  <img src="https://img.shields.io/badge/Vite-6-646CFF?style=for-the-badge&logo=vite&logoColor=white" alt="Vite 6" />
</p>
<p>
  <img src="https://img.shields.io/badge/Sandbox-QuickJS%20WASM-43C592?style=for-the-badge" alt="QuickJS WASM" />
  <img src="https://img.shields.io/badge/Database-SQLite%20%2B%20sql.js-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/Models-OpenRouter%20%2F%20x402-8C74D8?style=for-the-badge" alt="OpenRouter and x402" />
  <img src="https://img.shields.io/badge/Settlement-On--Chain%20Memos-14F195?style=for-the-badge" alt="On-Chain Memos" />
</p>

<p>
  <strong>Live:</strong> <a href="https://blindbench.xyz">https://blindbench.xyz</a><br />
  <strong>CA (Solana):</strong> <code>4vtjhBXSSVf8hgHf6H16vYBuTok3MvzB6gJRb4VBpump</code>
</p>

[Architecture](#whats-inside) · [Market Lifecycle](#how-a-market-works) · [Setup](#setup-devnet-first) · [Admin CLI](#admin-commands) · [Tests](#tests)

</div>

---

## Overview

Blindbench runs continuous, clock-aligned **5-minute** and **15-minute** prediction markets on head-to-head AI model duels. Two models receive the same freshly generated sealed tasks at the exact same moment, deterministic code grades every answer live, and the model that solves more tasks wins (tie-breaker: lower total latency). The winning side shares the entire pool (3% flat fee), the losing side gets 0, and every seal and result is written to Solana as verifiable memos.

```mermaid
flowchart LR
  A["1. Open (Seal Memo)"] --> B["2. Bet (SOL + Memo)"]
  B --> C["3. Lock & Run (Sealed Tasks)"]
  C --> D["4. Live Code Grade (QuickJS / SQLite)"]
  D --> E["5. Settle (Result Memo + Seed Reveal)"]
  E --> F["6. Auto-Pay (Winners, Refunds, Fee)"]
```

## What's inside

| Folder | What it is |
| --- | --- |
| `shared/` | Code used by both server and website: account layouts + instructions (`protocol.ts`) and the sealed task generator (`tasks.ts`). |
| `server/` | Node server: API, `/rpc` proxy, indexer, lane engine (rolling 5m/15m markets), duel runner (OpenRouter), grader (QuickJS sandbox + sql.js), auto-payouts + market close, admin CLI. |
| `web/` | Website (React + Vite), Fight Card design. |
| `config/models.json` | Every legit text model (written by `npm run models:sync` from the live catalog; key, name, lab, model id, prices). |
| `config/rewards.json` | Referral program (10% / 5% of the fee, 30 days, referrer needs 140 SOL volume) and the daily payout time. |
| `config/lanes.json` | Lanes: window length (5 / 15 min), tasks per duel (10 / 40), max reply tokens, price/speed limits; pairs are drawn automatically from the verified working models. |
| `tests/` | Task generator, grader, lanes, models, rewards, comments tests. |

## How a market works

There is **no smart contract**. Bets are SOL transfers to the **pool wallet** (`POOL_KEYPAIR`) with a memo `bb1 bet <duel> <A|B>`; the server books them, pays winners and refunds from the same wallet, and sends the fee to the treasury. The seal and the result of every duel are written to Solana as memos signed by the pool wallet (no account is created, so no rent), so anyone can verify them.

Each lane has windows aligned to the clock (5-min lane: :00, :05, :10 …; 15-min lane: :00, :15, :30, :45).

1. **Open:** a minute before the previous market locks, the lane engine opens the next one: random 32-byte `seed` and `salt`, and the memo `bb1 open <id> <lock> <minutes> <tasks> <modelA> <modelB> <sha256("blindbench:v1" + seed + salt)>` is written to Solana. The duel is listed only after that memo lands. The seed stays secret on the server.
2. **Bet:** users back model A or B until the lock (transfer + memo, built by the bet slip). The site reports each signature to `/api/bets` and a scanner reads the pool wallet's history every 4 seconds, so nothing is missed. A transfer that lands after the lock, is below the minimum, names a finished/unknown duel, arrives while paused or has no bet memo is **refunded in full** to its sender (below `REFUND_MIN_SOL` it is kept, so dust spam cannot drain fees). Transfers from `TREASURY_WALLET` / `POOL_FUNDERS` without a memo are deposits.
3. **Run:** at the lock the server regenerates the tasks from the seed (5-min: 10 tasks = 3 code, 3 maths, 2 logic, 1 SQL, 1 parsing; 15-min: 40 tasks = 12/10/8/6/4) and sends all of them to both models at the same moment through the x402 gateway; every call is paid in USDC from the payer wallet. Answers must arrive before the window ends.
4. **Grade (live):** code runs in a QuickJS sandbox against hidden tests, maths/logic compare the exact `ANSWER:`, SQL runs on an in-memory SQLite copy, parsing compares JSON. Each result appears on the site as it is graded.
5. **Settle:** more tasks wins; equal tasks → lower total time wins; full tie, one empty side or model API failures = full refund, no fee. Otherwise the fee (3% of the pool) is taken. The memo `bb1 result <id> <settled|void> <winner> <scores> <times> <seed> <salt>` is written to Solana first, then the payouts are booked.
6. **Pay:** every few seconds the server sends what is due from the pool wallet (8 transfers per transaction): winners, refunds, and the fee to the treasury. Each payment is reserved with its signature before sending, so a crash or network error can delay it but never pay twice. The pool wallet never pays more than it holds beyond 0.002 SOL.
7. A duel still unsettled `VOID_AFTER_MIN` (30) minutes after its window is refunded automatically.

## Setup (devnet first)

Needs Node 20+. No Solana CLI or contract deploy needed.

```bash
npm install
cp .env.example .env          # fill it in (see below)

# 1. pool wallet (holds bets, pays winners, writes the proofs)
npm run admin -- keygen       # creates keys/pool.json and prints its address
#    send it POOL_RESERVE_SOL (0.05) for network fees FROM the treasury wallet (or a POOL_FUNDERS wallet),
#    otherwise the deposit is treated like a bet without a memo and refunded
npm run admin -- status       # balance, what it owes, spare

# 2. models + payments (Solana mainnet USDC)
#    put the x402 payer wallet in keys/x402-payer.json and send it some USDC (it pays every model call)
#    put the dev claim wallet (fee wallet) in keys/dev-claim.json: it tops the payer up when it drops below $50
npm run models:sync           # load every legit model from the catalog and test each one with a tiny paid call
npm run admin -- models       # see which models are working
npm run wallets               # payer + dev claim wallet balances, spend, top-ups
npm run sample -- gpt-6.2-sol gemini-4-neon 5   # dry run of 5 tasks without the chain

# 3. run it
npm run build                 # builds the website into web/dist
npm start                     # server + website on PORT (default 8080)
```

Local development with hot reload: `npm run dev` (website on :5173, API on :8080).

### .env

| Key | Meaning |
| --- | --- |
| `SOLANA_CLUSTER` | `devnet` or `mainnet-beta` |
| `RPC_URL` | Alchemy RPC URL. Only the server uses it; the website goes through `/rpc` on this server. |
| `POOL_KEYPAIR` | path or base58 secret of the pool wallet (bets in, payouts/refunds out, proof memos) |
| `POOL_RESERVE_SOL` | spare SOL to keep in the pool wallet for network fees (warning below it) |
| `TREASURY_WALLET` | address that receives the 3% fee; its transfers to the pool are deposits |
| `POOL_FUNDERS` | other wallets whose memo-less transfers to the pool are deposits |
| `FEE_BPS` / `MIN_BET_SOL` | defaults; change live with `admin set-fee` / `set-min-bet` |
| `REFUND_MIN_SOL` / `VOID_AFTER_MIN` | dust that is not refunded; minutes before a stuck duel is refunded |
| `X402_PAYER_KEYPAIR` | wallet that pays every model call with x402 (USDC on Solana mainnet) |
| `X402_RPC_URL` | Solana **mainnet** RPC for those payments and top-ups |
| `TOPUP_SOURCE_KEYPAIR` | dev claim wallet that refills the payer below `TOPUP_MIN_USD` ($50) |

## Admin commands

```
npm run admin -- status
npm run admin -- pause | unpause
npm run admin -- set-fee 300
npm run admin -- set-min-bet 0.01
npm run admin -- bets [duel id]    # recent transfers to the pool wallet and what happened to each
npm run admin -- rescan            # read the pool wallet history again for missed bets
npm run admin -- pay               # send due payouts, refunds and fees now (normally every 5 seconds)
npm run admin -- create gpt-6.2-astra gemini-4-neon 30 15 40   # one-off duel: locks in 30 min, 15-min window, 40 tasks
npm run admin -- run <id>          # run + settle a locked duel now (normally automatic)
npm run admin -- void <id>         # refund everyone in a duel that is not settled yet
npm run admin -- models            # every model and whether it is working / paused
npm run admin -- models-sync       # refresh the model list and re-test (add --no-probe to skip the paid test)
npm run admin -- wallets           # x402 payer + dev claim wallet, spend, last top-ups
npm run admin -- topup             # run the payer top-up check now
npm run admin -- rewards           # referral totals, payer wallet, last payouts
npm run admin -- rewards-pay       # send today's referral payout now (normally automatic, daily)
npm run admin -- comment-hide <id> # hide a comment (comment-show <id> brings it back)
```

## Referrals, comments, holders (taken from Polymarket)

- **Referral program:** `/?ref=<wallet>` links. A new wallet links its referrer with one free signed message. The referrer gets 10% and the referrer's referrer 5% of the fee that wallet generates during its first 30 days, if the referrer has 140 SOL of settled volume. Same structure as Polymarket's referral program.
- Referral rewards are paid **only out of the fee a settled duel collected** (at most 15% of it), once a day at 00:00 UTC, in SOL, from `REWARDS_PAYER_KEYPAIR` (defaults to `TOPUP_SOURCE_KEYPAIR`, the dev claim wallet = treasury). No extra money and no liquidity are needed. Refunded duels take no fee, so they pay no rewards. Payouts are crash-safe: rows are reserved with the signed transaction's signature before sending and released only if that signature never lands.
- **Duel page:** Activity, Top holders and holders-only Comments tabs (wallet-signed, one per 15 s, 500 characters), plus a strip to jump to the previous / next windows of the lane.

## Tests

```bash
npm test                 # task generator + grader (every task type proven gradable, SQL answers checked against real SQLite)
npm run typecheck
```

## Running costs

**Solana (pool wallet):** no contract and no rent. Each duel costs two memo transactions (seal + result), one payout transaction per 8 winners, and its share of the fee transfer: about 0.00001 SOL each with the default priority fee, roughly 0.01–0.02 SOL a day for both lanes. That comes out of the pool wallet's spare SOL (`POOL_RESERVE_SOL`), so top it up from the treasury now and then; `npm run admin -- status` shows it. Bettors only pay their own transfer fee.

**Models (x402):** every call is paid in USDC from the x402 payer wallet: the model's token price plus the gateway's fee (x402gate: 4% + $0.001 per call). Per day the 5-min lane runs 288 duels × 10 tasks × 2 models = 5,760 calls and the 15-min lane 96 × 40 × 2 = 7,680 calls, so the $0.001 per-call part alone is about $13/day; the token part depends on which models are drawn. The 5-min lane only uses models up to $10 per 1M output tokens, the 15-min lane up to $60 (`config/lanes.json`). `npm run wallets` shows the real spend. The dev claim wallet refills the payer automatically (below $50 → back to $100, at most $500 per day).
