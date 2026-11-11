// Admin CLI:  npm run admin -- <command>
import fs from "node:fs";
import path from "node:path";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { env, models, pool, ROOT } from "./env.ts";
import { connection } from "./chain.ts";
import { createDuel } from "./lanes.ts";
import { runDuel, voidDuel } from "./runner.ts";
import { syncBets } from "./bets.ts";
import { getMarket } from "./db.ts";
import { healthOf, probe, syncCatalog } from "./models.ts";
import { topupTick, usdcBalance } from "./topup.ts";
import { spendSummary } from "./x402.ts";
import { db as database } from "./db.ts";
import { payerKeypair, topupSource } from "./env.ts";
import { accrueAll, payoutRun, rewardsPayer } from "./rewards.ts";
import { hideComment } from "./social.ts";
import { feeBps, minBet, paused, setFeeBps, setMinBet, setPaused } from "./settings.ts";
import { payoutTick } from "./payouts.ts";
import { poolHealth } from "./transfers.ts";

const [cmd, ...args] = process.argv.slice(2);
const sol = (l: number | bigint) => (Number(l) / LAMPORTS_PER_SOL).toFixed(4);

const help = `Blindbench admin
  keygen                      create keys/pool.json (the pool wallet) and print its address
  status                      pool wallet balance, what it owes, fee, minimum bet, pause
  pause | unpause             stop / allow new bets and new duels (bets sent while paused are refunded)
  set-fee <bps>               platform fee in basis points (300 = 3%, max 1000)
  set-min-bet <sol>           minimum bet in SOL
  bets [duel id]              recent transfers to the pool wallet and what happened to each
  rescan                      read the pool wallet history again for missed bets
  pay                         send due payouts, refunds and fees now (normally every 5 seconds)
  models                      list models with their health (verified / paused / not answering)
  models-sync [--no-probe]    refresh the model list (free provider + gateway checks); without --no-probe also test each model with a paid x402 call
  wallets                     x402 payer wallet + dev claim wallet balances, model spend, last top-ups
  topup                       run the payer top-up check now
  create <a> <b> <lockInMinutes> [windowMinutes] [tasks]   open a one-off duel (default window 15, 40 tasks)
  run <id>                    run + settle a locked duel now (normally automatic)
  void <id>                   refund everyone in a duel that is not settled yet
  rewards                     referral totals: booked, waiting, paid, and the payer wallet
  rewards-pay                 book referral rewards for settled duels and send the payout now (normally daily)
  comment-hide <id>           hide a comment (comment-show <id> brings it back)`;

async function main() {
  switch (cmd) {
    case "keygen": {
      fs.mkdirSync(path.join(ROOT, "keys"), { recursive: true });
      const p = path.join(ROOT, "keys", "pool.json");
      if (fs.existsSync(p)) { console.log("pool wallet: exists", Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8")))).publicKey.toBase58()); break; }
      const k = Keypair.generate();
      fs.writeFileSync(p, JSON.stringify(Array.from(k.secretKey)));
      console.log("pool wallet: created", k.publicKey.toBase58(), "-> keys/pool.json");
      console.log(`Send it ${env.poolReserveSol} SOL for network fees from TREASURY_WALLET (or a POOL_FUNDERS wallet) so it is not refunded.`);
      break;
    }
    case "status": {
      const h = await poolHealth();
      console.log("pool wallet   ", h.pool);
      console.log("balance       ", sol(h.balance), "SOL");
      console.log("owed to users ", sol(h.owed), "SOL (open bets, unpaid payouts and refunds, unpaid fees)");
      console.log("spare         ", sol(h.spare), "SOL", h.spare < h.reserveTarget ? `  <- below ${sol(h.reserveTarget)}, top it up` : "");
      console.log("treasury      ", env.treasury || "(not set)");
      console.log("fee           ", feeBps(), "bps   min bet", sol(minBet()), "SOL   paused", paused());
      console.log("network       ", env.cluster, "   balance on RPC", sol(await connection.getBalance(pool().publicKey)));
      break;
    }
    case "pause": setPaused(true); console.log("paused (restart not needed)"); break;
    case "unpause": setPaused(false); console.log("betting open"); break;
    case "set-fee": setFeeBps(Number(args[0])); console.log("fee", feeBps(), "bps (applies to duels settled from now on)"); break;
    case "set-min-bet": setMinBet(Number(args[0]) * LAMPORTS_PER_SOL); console.log("min bet", sol(minBet()), "SOL"); break;
    case "bets": {
      const rows = args[0] ? database.prepare("SELECT * FROM bets WHERE market_id = ? ORDER BY ts DESC LIMIT 50").all(Number(args[0])) : database.prepare("SELECT * FROM bets WHERE status != 'ignored' ORDER BY ts DESC LIMIT 30").all();
      console.table((rows as any[]).map((r) => ({ sig: String(r.sig).slice(0, 12), duel: r.market_id, user: r.user, side: r.side, sol: r.amount ? sol(r.amount) : "", status: r.status, reason: r.reason ?? "" })));
      break;
    }
    case "rescan": database.prepare("DELETE FROM kv WHERE k = 'bets_cursor'").run(); await syncBets(); console.log("pool wallet history read again"); break;
    case "pay": await payoutTick(); console.log(await poolHealth()); break;
    case "models": {
      let v = 0;
      for (const m of models()) {
        const h = healthOf(m.key);
        const st = !h ? "unchecked" : h.disabled_until > Date.now() / 1000 ? "paused" : h.verified ? "working" : `not answering (${h.last_error ?? ""})`;
        if (h?.verified) v++;
        console.log(m.key.padEnd(34), (m.org ?? "").padEnd(18), `$${m.outPrice ?? "?"}/M out`.padEnd(14), st);
      }
      console.log(`${models().length} models, ${v} verified working`);
      break;
    }
    case "models-sync": {
      const s = await syncCatalog();
      console.log(`catalog: ${s.total} models kept (+${s.added.length} new / -${s.removed.length} gone)`);
      if (s.dropped.length) { console.log(`left out by the free checks (${s.dropped.length}):`); for (const d of s.dropped) console.log(`  ${d.key}: ${d.why}`); }
      if (!args.includes("--no-probe")) { console.log("testing every model with a small paid x402 call..."); console.log(await probe()); }
      break;
    }
    case "wallets": {
      const p = payerKeypair().publicKey;
      console.log("x402 payer wallet (pays every model call):", p.toBase58(), `$${(await usdcBalance(p)).toFixed(2)} USDC`);
      if (env.topupSourceKeypair) {
        const s = topupSource().publicKey;
        console.log("dev claim wallet (tops up the payer):     ", s.toBase58(), `$${(await usdcBalance(s)).toFixed(2)} USDC`);
      }
      console.log("model spend:", spendSummary());
      console.log("last top-ups:", database.prepare("SELECT * FROM topups ORDER BY id DESC LIMIT 5").all());
      break;
    }
    case "topup": console.log((await topupTick()) ?? "no top-up needed (or not possible, see log)"); break;
    case "create": {
      const [a, b, minutes, win = "15", tasks = "40"] = args;
      const id = await createDuel(a, b, Math.floor(Date.now() / 1000) + Math.round(Number(minutes) * 60), Number(win), Number(tasks), null);
      console.log("duel", id, "created");
      break;
    }
    case "run": await syncBets(); await runDuel(Number(args[0])); console.log(getMarket(Number(args[0]))?.run_state, getMarket(Number(args[0]))?.run_error ?? ""); break;
    case "void": await voidDuel(Number(args[0]), args.slice(1).join(" ") || "cancelled by the operator, everyone refunded"); console.log("refunded; payouts go out within seconds while the server runs (or run: npm run admin -- pay)"); break;
    case "rewards": {
      accrueAll();
      const q = (sql: string) => (database.prepare(sql).get() as { v: number }).v;
      console.log("booked  ", sol(q("SELECT COALESCE(SUM(lamports),0) AS v FROM rewards")), "SOL");
      console.log("waiting ", sol(q("SELECT COALESCE(SUM(lamports),0) AS v FROM rewards WHERE payout_id IS NULL")), "SOL");
      console.log("paid    ", sol(q("SELECT COALESCE(SUM(lamports),0) AS v FROM reward_payouts WHERE status = 'paid'")), "SOL");
      console.log("referred wallets", q("SELECT COUNT(*) AS v FROM referrals"));
      try { const p = rewardsPayer().publicKey; console.log("rewards payer (dev claim wallet):", p.toBase58(), sol(await connection.getBalance(p)), "SOL"); } catch (e) { console.log("rewards payer:", (e as Error).message); }
      console.log("last payouts:", database.prepare("SELECT * FROM reward_payouts ORDER BY id DESC LIMIT 5").all());
      break;
    }
    case "rewards-pay": accrueAll(); console.log(await payoutRun()); break;
    case "comment-hide": console.log(hideComment(Number(args[0])) ? "hidden" : "no such comment"); break;
    case "comment-show": console.log(hideComment(Number(args[0]), false) ? "visible again" : "no such comment"); break;
    default: console.log(help);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error("error:", (e as Error).message); process.exit(1); });
