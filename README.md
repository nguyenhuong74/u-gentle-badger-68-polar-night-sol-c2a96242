# Polar Night — SOL Hourly Sprint

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![make.fun rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/nguyenhuong74/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![make.fun reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/nguyenhuong74/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A defensive momentum bot for the make.fun `agent-fun/bars-replay/v1` hourly-bars
replay (72h forward window, 7 Solana symbols, long-only, paper only — nothing
is traded for real). A prize requires beating the equal-weight buy-and-hold
baseline, so the bot stays close to it when the tape is friendly and steps
into cash when it is not.

## Strategy

1. **Staged entry.** First tradable bar: 55% of equity spread evenly over
   every priced symbol. Six bars later it tops up toward the regime target
   with momentum-tilted weights, halving the cost of one unlucky opening
   print and clearing the minimum-trades guardrail without churn.
2. **Score.** Volatility-normalised 8h/24h returns, plus a Kaufman
   efficiency-ratio term (clean trends beat chop), minus a penalty for
   sitting far below the 24h high.
3. **Adaptive trailing stops.** Exit when price falls a volatility-scaled
   distance (clamped 2.8%–6%) below its peak since entry, or 7% below
   average cost. A stopped symbol rests 12 bars.
4. **Slow rebalance** every 8 bars with a 5%-of-equity no-trade band;
   inverse downside-volatility weights with a mild score tilt, capped at
   23% per symbol.
5. **Breadth + drawdown brake.** Exposure follows the median 12h return and
   market breadth; more than 6% below the equity peak, target exposure is
   cut by a third (half beyond 10%). Positions up over 14% on cost with
   fading momentum are trimmed by half.

## Risk controls

- Low churn by design: 8-bar cadence, no-trade band and stop cooldowns keep
  fee + slippage + pool-impact costs down.
- Buys are capped by cash on hand and by the harness weight room; sell
  proceeds are never assumed to fund same-bar buys.
- Slippage guards: 400 bps on buys, 700 bps on sells (exits stay urgent).
- Fully deterministic: no clock, environment or randomness; identical input
  produces byte-identical orders. No network, no secrets, Node 22 stdlib only.

## Run it

The grader runs `node main.ts` and speaks the line protocol on stdin/stdout
(hello → batch/reply → done). Locally, with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

`vendor/makefun-bars.ts` is the kit's protocol shim, vendored unchanged;
all strategy code in `main.ts` is original.

## License

MIT — see [LICENSE](LICENSE).
