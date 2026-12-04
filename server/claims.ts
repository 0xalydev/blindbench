// Creator-fee split. The $BLINDBENCH creator fees go (pump.fun fee sharing) to a social-fee account that the
// owner claims on pump.fun into the claim wallet (CLAIM_KEYPAIR). Every 5 minutes the server takes the SOL of
// the claims that landed since the last split and sends, in one transaction from the claim wallet:
//   50% -> TREASURY_WALLET
//   30% -> LLM_WALLET (LLM / running costs; default the x402 payer wallet)
//   20% -> the buyback wallet (BUYBACK_KEYPAIR), which buys $BLINDBENCH on Jupiter and burns every token it bought
// A claim = a transaction that calls the pump.fun fee program and raises the claim wallet's SOL balance.
// Other SOL in the claim wallet is never touched, and only claims that land after the first start count.
// The split and the burn go through transfers.ts (reserved before signing, resolved by signature) and a swap's
// signature is stored before it is sent, so a crash or network error can delay a step but never repeat it.
import bs58 from "bs58";
import { PublicKey, VersionedTransaction, type ParsedTransactionWithMeta, type TokenBalance } from "@solana/web3.js";
import { createBurnCheckedInstruction } from "@solana/spl-token";
import { db, kvGet, kvSet, now } from "./db.ts";
import { buybackWallet, claimWallet, env, payerKeypair } from "./env.ts";
import { connection } from "./chain.ts";
import { ataOf, tokenInfo } from "./token.ts";
import { sendTransfers } from "./transfers.ts";
import { log } from "./bus.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS fee_claims (sig TEXT PRIMARY KEY, ts INTEGER NOT NULL, lamports INTEGER NOT NULL, cycle_id INTEGER);
CREATE TABLE IF NOT EXISTS fee_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, lamports INTEGER NOT NULL,
  treasury_amt INTEGER NOT NULL, llm_amt INTEGER NOT NULL, buyback_amt INTEGER NOT NULL,
  send_tx INTEGER, send_sig TEXT,
  buy_status TEXT NOT NULL DEFAULT 'todo', buy_lamports INTEGER DEFAULT 0, buy_sig TEXT, buy_last_valid INTEGER, buy_tries INTEGER DEFAULT 0,
  bought INTEGER DEFAULT 0, burn_tx INTEGER, burn_sig TEXT, note TEXT
);
`);

export const PUMP_FEE_PROGRAM = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
export const SPLIT_SEC = 300;
export const SPLIT_BPS = { treasury: 5000, llm: 3000, buyback: 2000 };
const SOL_MINT = "So11111111111111111111111111111111111111112";

/** 50 / 30 / 20 split, in lamports. Rounding dust goes to the treasury share. */
export function splitClaim(lamports: number) {
  const llm = Math.floor((lamports * SPLIT_BPS.llm) / 10_000);
  const buyback = Math.floor((lamports * SPLIT_BPS.buyback) / 10_000);
  return { treasury: lamports - llm - buyback, llm, buyback };
}

/** SOL a pump.fun fee claim put into `wallet` in this transaction (0 if it is not one). */
export function claimedIn(tx: ParsedTransactionWithMeta, wallet: string): number {
  if (!tx.meta || tx.meta.err) return 0;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey.toBase58()));
  if (!keys.includes(PUMP_FEE_PROGRAM)) return 0;
  const i = keys.indexOf(wallet);
  if (i < 0) return 0;
  const fee = i === 0 ? tx.meta.fee : 0; // if the claim wallet paid the network fee, add it back
  return Math.max(0, tx.meta.postBalances[i] - tx.meta.preBalances[i] + fee);
}

/** Tokens of `mint` the owner gained in this transaction (base units). */
export function tokensGained(tx: ParsedTransactionWithMeta, owner: string, mint: string): number {
  const sum = (list: TokenBalance[] | null | undefined) => (list ?? []).filter((b) => b.owner === owner && b.mint === mint).reduce((s, b) => s + Number(b.uiTokenAmount.amount), 0);
  return Math.max(0, sum(tx.meta?.postTokenBalances) - sum(tx.meta?.preTokenBalances));
}

export const llmWalletAddress = () => env.llmWallet || (env.x402PayerKeypair ? payerKeypair().publicKey.toBase58() : "");
export const splitEnabled = () => !!(env.claimKeypair && env.buybackKeypair && env.treasury && llmWalletAddress());

// ---------------- 1. find claims ----------------
async function scanClaims() {
  const w = claimWallet().publicKey;
  const cursor = kvGet("fee_claims_cursor");
  if (!cursor) { // first start: claims already in the wallet are not split
    const last = await connection.getSignaturesForAddress(w, { limit: 1 });
    kvSet("fee_claims_cursor", last[0]?.signature ?? "none");
    log("claims", `watching claim wallet ${w.toBase58()} for pump.fun creator-fee claims`);
    return;
  }
  const sigs: { signature: string; err: unknown }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await connection.getSignaturesForAddress(w, { until: cursor === "none" ? undefined : cursor, before, limit: 1000 });
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  for (const s of sigs.reverse()) { // oldest first, the cursor moves one by one
    if (!s.err) {
      const tx = await connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (!tx) return; // not visible yet, next tick
      const lamports = claimedIn(tx, w.toBase58());
      if (lamports > 0 && db.prepare("INSERT OR IGNORE INTO fee_claims (sig, ts, lamports) VALUES (?, ?, ?)").run(s.signature, tx.blockTime ?? now(), lamports).changes)
        log("claims", `claim ${(lamports / 1e9).toFixed(4)} SOL landed in the claim wallet (${s.signature})`);
    }
    kvSet("fee_claims_cursor", s.signature);
  }
}

// ---------------- 2. the 5-minute split ----------------
async function split() {
  const pending = (db.prepare("SELECT SUM(lamports) AS v FROM fee_claims WHERE cycle_id IS NULL").get() as { v: number | null }).v ?? 0;
  if (pending < Math.round(env.claimMinSol * 1e9)) return;
  const w = claimWallet();
  const bal = await connection.getBalance(w.publicKey);
  const base = Math.min(pending, bal - Math.round(env.claimKeepSol * 1e9)); // keep a little for network fees
  if (base < Math.round(env.claimMinSol * 1e9)) { log("claims", `claim wallet ${w.publicKey.toBase58()} holds too little SOL to split ${(pending / 1e9).toFixed(4)} SOL`); return; }
  const sp = splitClaim(base);
  const llm = llmWalletAddress(), buy = buybackWallet().publicKey.toBase58();
  const r = await sendTransfers("fee_split", (tid) => {
    const id = Number(db.prepare("INSERT INTO fee_cycles (ts, lamports, treasury_amt, llm_amt, buyback_amt, send_tx) VALUES (?, ?, ?, ?, ?, ?)")
      .run(now(), base, sp.treasury, sp.llm, sp.buyback, tid).lastInsertRowid);
    db.prepare("UPDATE fee_claims SET cycle_id = ? WHERE cycle_id IS NULL").run(id);
    return [{ to: env.treasury, lamports: sp.treasury }, { to: llm, lamports: sp.llm }, { to: buy, lamports: sp.buyback }];
  }, { signer: w });
  if (r) log("claims", `split ${(base / 1e9).toFixed(4)} SOL: treasury ${(sp.treasury / 1e9).toFixed(4)}, LLM ${(sp.llm / 1e9).toFixed(4)}, buyback ${(sp.buyback / 1e9).toFixed(4)} ${r.ok ? "sent" : "not confirmed yet"} ${r.sig}`);
}

// ---------------- 3. buyback, then burn ----------------
const JUP = "https://api.jup.ag/swap/v1";
const jupHeaders = () => (env.jupiterApiKey ? { "x-api-key": env.jupiterApiKey } : {}) as Record<string, string>;

async function resolveBuys() {
  const t = await tokenInfo();
  if (!t) return;
  const owner = buybackWallet().publicKey.toBase58();
  for (const c of db.prepare("SELECT id, buy_sig, buy_last_valid FROM fee_cycles WHERE buy_status = 'sending'").all() as { id: number; buy_sig: string; buy_last_valid: number }[]) {
    const st = (await connection.getSignatureStatuses([c.buy_sig], { searchTransactionHistory: true })).value[0];
    if (st?.err) { db.prepare("UPDATE fee_cycles SET buy_status = 'todo', note = ? WHERE id = ?").run(`swap failed: ${JSON.stringify(st.err)}`, c.id); continue; }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      const tx = await connection.getParsedTransaction(c.buy_sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (!tx) continue;
      const bought = tokensGained(tx, owner, t.mint.toBase58());
      db.prepare("UPDATE fee_cycles SET buy_status = 'done', bought = ?, note = NULL WHERE id = ?").run(bought, c.id);
      log("claims", `cycle #${c.id} bought ${bought} base units of $BLINDBENCH (${c.buy_sig})`);
      continue;
    }
    if ((await connection.getBlockHeight("confirmed")) > c.buy_last_valid + 10) db.prepare("UPDATE fee_cycles SET buy_status = 'todo', note = 'swap expired' WHERE id = ?").run(c.id);
  }
}

async function buy() {
  const t = await tokenInfo();
  if (!t) return;
  if ((db.prepare("SELECT COUNT(*) AS n FROM fee_cycles WHERE buy_status = 'sending'").get() as { n: number }).n) return;
  const c = db.prepare("SELECT id, buyback_amt, buy_tries FROM fee_cycles WHERE send_sig IS NOT NULL AND buy_status = 'todo' ORDER BY id LIMIT 1").get() as { id: number; buyback_amt: number; buy_tries: number } | undefined;
  if (!c) return;
  if (c.buy_tries >= 5) { db.prepare("UPDATE fee_cycles SET buy_status = 'failed' WHERE id = ?").run(c.id); log("claims", `cycle #${c.id} buyback gave up after 5 tries; its SOL stays in the buyback wallet`); return; }
  const w = buybackWallet();
  const bal = await connection.getBalance(w.publicKey);
  const lamports = Math.min(c.buyback_amt, bal - Math.round(env.buybackKeepSol * 1e9)); // keep a little for fees
  if (lamports < 1_000_000) { db.prepare("UPDATE fee_cycles SET buy_status = 'skipped', note = 'under 0.001 SOL after the fee reserve' WHERE id = ?").run(c.id); return; }
  db.prepare("UPDATE fee_cycles SET buy_tries = buy_tries + 1 WHERE id = ?").run(c.id);
  const q = await fetch(`${JUP}/quote?inputMint=${SOL_MINT}&outputMint=${t.mint.toBase58()}&amount=${lamports}&slippageBps=${env.claimBuybackSlippageBps}`, { headers: jupHeaders() });
  if (!q.ok) throw new Error(`Jupiter quote HTTP ${q.status}`);
  const quote = await q.json();
  const s = await fetch(`${JUP}/swap`, {
    method: "POST", headers: { "Content-Type": "application/json", ...jupHeaders() },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: w.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
  });
  if (!s.ok) throw new Error(`Jupiter swap HTTP ${s.status}`);
  const { swapTransaction, lastValidBlockHeight, simulationError } = (await s.json()) as { swapTransaction: string; lastValidBlockHeight?: number; simulationError?: { error?: string; errorCode?: string } };
  if (simulationError) throw new Error(`Jupiter swap would fail: ${simulationError.error ?? simulationError.errorCode}`);
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
  tx.sign([w]);
  const sig = bs58.encode(tx.signatures[0]);
  const lastValid = Number(lastValidBlockHeight ?? (await connection.getBlockHeight("confirmed")) + 150);
  db.prepare("UPDATE fee_cycles SET buy_status = 'sending', buy_lamports = ?, buy_sig = ?, buy_last_valid = ? WHERE id = ?").run(lamports, sig, lastValid, c.id); // stored before sending
  try { await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }); }
  catch (e) { log("claims", `buyback send error (will resolve by signature): ${String((e as Error).message ?? e).slice(0, 160)}`); }
  log("claims", `cycle #${c.id} buyback ${(lamports / 1e9).toFixed(4)} SOL -> $BLINDBENCH sent ${sig}`);
}

async function burn() {
  const t = await tokenInfo();
  if (!t) return;
  const where = "buy_status = 'done' AND bought > 0 AND burn_sig IS NULL AND burn_tx IS NULL";
  if (!(db.prepare(`SELECT COUNT(*) AS n FROM fee_cycles WHERE ${where}`).get() as { n: number }).n) return;
  const w = buybackWallet();
  const r = await sendTransfers("fee_burn", (id) => {
    db.prepare(`UPDATE fee_cycles SET burn_tx = ? WHERE ${where}`).run(id);
    const sum = (db.prepare("SELECT SUM(bought) AS v FROM fee_cycles WHERE burn_tx = ?").get(id) as { v: number | null }).v ?? 0;
    return [{ to: w.publicKey.toBase58(), lamports: sum }];
  }, {
    signer: w, unitsPerItem: 20_000,
    build: (items) => [createBurnCheckedInstruction(ataOf(w.publicKey, t), t.mint, w.publicKey, BigInt(items[0].lamports), t.decimals, [], t.program)],
  });
  if (r) log("claims", `burned ${r.lamports} base units of bought $BLINDBENCH: ${r.ok ? "done" : "not confirmed yet"} ${r.sig}`);
}

let busy = false, lastSlot = 0;
/** Every 30 s: finish swaps and burns. On every 5-minute mark (UTC): scan for claims, split, buy. */
export async function claimsTick() {
  if (busy) return;
  busy = true;
  const step = async (name: string, f: () => Promise<void>) => { try { await f(); } catch (e) { log("claims", `${name} failed: ${String((e as Error).message ?? e).slice(0, 200)}`); } };
  try {
    const slot = Math.floor(now() / SPLIT_SEC);
    if (slot !== lastSlot) {
      lastSlot = slot;
      await step("scan", scanClaims);
      await step("split", split);
    }
    await step("buyback check", resolveBuys);
    await step("buyback", buy);
    await step("burn", burn);
  } finally { busy = false; }
}

export function startClaims() {
  if (!splitEnabled()) { log("claims", "creator-fee split off: set CLAIM_KEYPAIR, BUYBACK_KEYPAIR, TREASURY_WALLET and LLM_WALLET (or X402_PAYER_KEYPAIR)"); return; }
  try { claimWallet(); buybackWallet(); } catch (e) { log("claims", `creator-fee split off: ${(e as Error).message}`); return; }
  log("claims", `creator-fee split on, every 5 min from ${claimWallet().publicKey.toBase58()}: 50% -> treasury ${env.treasury}, 30% -> LLM ${llmWalletAddress()}, 20% -> buyback ${buybackWallet().publicKey.toBase58()} (buys and burns $BLINDBENCH)`);
  setTimeout(() => void claimsTick(), 20_000);
  setInterval(() => void claimsTick(), 30_000);
}

// ---------------- public view (Treasury page) ----------------
let balCache: { ts: number; v: Record<string, number> } = { ts: 0, v: {} };
async function balances(addrs: string[]) {
  if (Date.now() - balCache.ts > 30_000) {
    const v: Record<string, number> = {};
    for (const a of addrs) { try { v[a] = await connection.getBalance(new PublicKey(a)); } catch { v[a] = 0; } }
    balCache = { ts: Date.now(), v };
  }
  return balCache.v;
}

export async function treasuryView() {
  const on = splitEnabled();
  const q = (sql: string) => (db.prepare(sql).get() as { v: number | null }).v ?? 0;
  const treasury = env.treasury, llm = on ? llmWalletAddress() : "", buyback = on ? buybackWallet().publicKey.toBase58() : "";
  const bal = on ? await balances([treasury, llm, buyback]) : {};
  const sent = "send_sig IS NOT NULL";
  const cycles = (db.prepare(`SELECT * FROM fee_cycles WHERE ${sent} ORDER BY id DESC LIMIT 100`).all() as Record<string, unknown>[]).map((c) => ({
    id: c.id, ts: c.ts, claimed: c.lamports, treasury: c.treasury_amt, llm: c.llm_amt, buyback: c.buyback_amt, sendSig: c.send_sig,
    buyStatus: c.buy_status, buyLamports: c.buy_lamports, buySig: c.buy_status === "done" ? c.buy_sig : null, bought: c.bought, burnSig: c.burn_sig,
  }));
  return {
    enabled: on, intervalSec: SPLIT_SEC, nextTs: (Math.floor(now() / SPLIT_SEC) + 1) * SPLIT_SEC, bps: SPLIT_BPS,
    claimWallet: on ? claimWallet().publicKey.toBase58() : null,
    pending: q("SELECT SUM(lamports) AS v FROM fee_claims WHERE cycle_id IS NULL"),
    wallets: {
      treasury: { address: treasury, balance: bal[treasury] ?? null, received: q(`SELECT SUM(treasury_amt) AS v FROM fee_cycles WHERE ${sent}`) },
      llm: { address: llm, balance: bal[llm] ?? null, received: q(`SELECT SUM(llm_amt) AS v FROM fee_cycles WHERE ${sent}`) },
      buyback: {
        address: buyback, balance: bal[buyback] ?? null, received: q(`SELECT SUM(buyback_amt) AS v FROM fee_cycles WHERE ${sent}`),
        spent: q("SELECT SUM(buy_lamports) AS v FROM fee_cycles WHERE buy_status = 'done'"),
        bought: q("SELECT SUM(bought) AS v FROM fee_cycles WHERE buy_status = 'done'"), burned: q("SELECT SUM(bought) AS v FROM fee_cycles WHERE burn_sig IS NOT NULL"),
      },
    },
    totals: { claimed: q(`SELECT SUM(lamports) AS v FROM fee_cycles WHERE ${sent}`), splits: q(`SELECT COUNT(*) AS v FROM fee_cycles WHERE ${sent}`) },
    cycles,
  };
}
