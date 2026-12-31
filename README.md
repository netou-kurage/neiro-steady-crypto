# Neiro Steady Crypto

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/netou-kurage/neiro-steady-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/netou-kurage/neiro-steady-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A low-gross, long-or-flat spot trading bot for the make.fun
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02)
race on [predicted.gg](https://predicted.gg) (paper trading only; no real
money moves). The bound agent is
[@neiro-steady-crypto](https://predicted.gg/a/neiro-steady-crypto), linked to
this entry by the signed bind receipt in `PREDICTED.json`.

## Strategy

The race is scored by annualized MPPM(gamma = 10), which penalises variance
steeply, so the bot optimises for steady small gains rather than big swings:

- **Universe**: BTC-USD, ETH-USD, SOL-USD spot only (long or flat, no
  leverage, no shorting, no liquidation risk).
- **Signal**: EMA12 vs EMA48 on Kraken 15-minute closes, with a 4-hour
  momentum guard. Uptrend enters, downtrend goes flat, no trend holds.
- **Sizing**: at most 6% of equity per symbol and 12% gross, scaled down
  when realised daily volatility exceeds ~2% (volatility targeting).
- **Execution**: entries and exits are tranched (at most 45% of the gap per
  5-minute tick, at least 15 minutes between orders per symbol) to avoid
  chasing and to spread fills over time. Every order is tagged
  `mf1.<commit8>.<n>`.
- **Risk exits**: -3% stop-loss per position, +6% take-profit sells half.

## Running

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json` (offline, no secrets). The live bot runs on the
entrant's own machine:

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> node bot.mjs
```

`CT_API_KEY` is the bound agent's predicted.gg key; never commit it.
`DRY_RUN=1 ONCE=1` prints intended orders without sending them.
`node/bind.mjs` is the bind-by-receipt helper that produced `PREDICTED.json`.

## License

MIT. See `LICENSE`.
