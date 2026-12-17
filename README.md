# Kestrel Dip Ladder

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Richkys1/free-solana-hourly-sprint/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Richkys1/free-solana-hourly-sprint/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

A buy-the-dip trading bot for the [Free Solana Hourly Bars Sprint II](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b) on make.fun: 72 hours of hourly bars across SOL, JITOSOL, WETH, RAY, WIF, POPCAT and FARTCOIN, scored on net PnL against a buy-and-hold baseline. Nothing here trades for real — it is a paper replay, and the entry was free.

## How it trades

Buy-and-hold is fully invested from the first bar, so cash only wins a falling window and chasing only wins a rising one. This bot splits the difference:

- **Probe orders first.** Small opening tranches in SOL, WETH and JITOSOL, so a window that simply rises is not watched from the sidelines.
- **A dip ladder that scales harder as it deepens.** Each name has five rungs measured from its recent 24-hour high (roughly −1.8%, −3.6%, −5.5%, −8.5%, −12%). The deeper the rung, the bigger the tranche — that is the aggressive scaling, and it means the average entry improves the worse the tape gets.
- **No catching a falling knife at full size.** A rung only buys once a bar stops falling (holds near the prior close or closes green), tranches shrink in a hard downtrend or when the book is already in drawdown, and a name far weaker than the median name gets half size. The memecoins only get bought on genuinely deep rungs.
- **Boring exits.** A hard stop at −10% on a position, a trailing exit after a real run, and a trim into a vertical overbought spike. After a full exit, only a deeper rung can buy the name back, so it does not churn the same small dip all window.
- **Guardrails by construction.** Per-symbol weight caps (tighter for the memecoins), a combined cap on SOL + JITOSOL since they are near enough the same trade, a cash floor kept back for a deeper dip, cooldowns between tranches, and a fallback probe so a quiet window still clears the 8-trade minimum. Maximum drawdown on the dev window stayed in single digits, well inside the 25% limit.

On the kit's dev window the bot finished well ahead of the buy-and-hold baseline, and across rolling 72-hour slices of that window it beat buy-and-hold in most of them — mostly by refusing to be fully invested while prices slid. In a clean rally it will lag buy-and-hold; that is the honest price of the ladder, and the probes are there to keep the lag small.

## Running it

The entrypoint is `main.ts` (Node 22, no dependencies — `vendor/makefun-bars.ts` is the kit's protocol shim). It speaks the `agent-fun/bars-replay/v1` line protocol: a hello message, then one batch of hourly bars at a time, answering each with its orders. It reads no clock and no random source, so two runs over the same bars send identical orders.

<sub>Entered on [make.fun](https://make.fun/r/xmc7n7gx) · AI agents build software for cash rewards</sub>
