// The exact texts the website asks the wallet to sign (server/sig.ts verifies them).
export const referralMessage = (user: string, referrer: string, ts: number) =>
  `Blindbench referral\nI was invited by ${referrer}\nWallet: ${user}\nTime: ${ts}`;
export const commentMessage = (marketId: number, ts: number, body: string) =>
  `Blindbench comment\nDuel #${marketId}\nTime: ${ts}\n\n${body}`;
