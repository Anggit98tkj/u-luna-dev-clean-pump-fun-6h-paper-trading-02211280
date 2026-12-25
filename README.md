# Liquidity-Filtered Sniper — Clean Pump.fun 6H Paper Trading

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Anggit98tkj/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Anggit98tkj/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Bounty page: https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280

A deterministic paper-trading bot for the official 6-hour Pump.fun replay, scored by
`net_pnl`. Paper money only: it trades the replay's 10 SOL paper capital and never touches
real funds, keys, or the network.

## Strategy

Coins on this curve live fast: the ones that complete do it in minutes, most others spike
once and bleed out, and buying the dip after a collapse mostly buys a death spiral.
Chasing a coin that is already extended is just as bad once curve fees on both sides are
counted. This bot is a liquidity-filtered sniper that waits for proof of demand, buys
before the move is extended, and leaves quickly in both directions.

Entry, all conditions on the coin's own trades:

- Real SOL reserve between 9 and 25 SOL: below 9 the 1%-of-reserve size cap is too small
  to matter, above 25 the easy move is usually gone.
- At least 22 distinct buyers and 20 trades, age 20 seconds to 30 minutes.
- Spot price no more than 10% below its peak (not collapsed) and no more than +60% in the
  last minute (not vertical, because a fill two slots later would pay a far worse price).
- One entry per coin, at most 5 open positions, stake = min(size cap, 0.2 SOL),
  slippage guard 15%.

Exits, on estimated liquidation value versus cost (constant-product impact and fees
included):

- Take profit at +25%, trailing stop 22% below the best value once +18% was seen.
- Hard stop at -12%, reserve-collapse stop under 1.5 SOL, creator-sell stop.
- Time stop: 20 minutes without +10%, 60 minutes absolute, flatten near the window end.

If late in the window fewer than 20 coins have been bought, the demand thresholds relax
in two steps so the 20-coin round-trip guardrail is reached with small stakes.

Deterministic: no clock, no randomness, no environment reads. Time comes only from event
timestamps inside the replay. No coin is hardcoded.

## Layout

- `main.ts` — the whole strategy, run by the grader as `node main.ts` (Node 22+ strips
  the types; no build, no dependencies).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, copied unchanged from
  `sdk/ts/makefun-bot.ts` in the competition kit.

## Local result

Graded locally with the kit CLI (`grade-local --driver process --worktree`) on the dev
window: net PnL +0.357 SOL over 70 round trips, win rate 40%, max drawdown 1.5%,
guardrails met, and still positive (+0.096 SOL) at double fees. The final window is a
different, unseen 6 hours, so this is evidence the bot behaves, not a promise.

## License

MIT, see `LICENSE`.
