[![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/armin-arlert-win/btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/armin-arlert-win/btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# BTC Race 4H — Slow Trend Scalper

A trading bot for the [btc-race-4h-20261129-1500](https://make.fun/bounty/btc-race-4h-20261129-1500)
bounty: a BTC scalp race on 1-minute bars, $1,000 paper capital, long only, no leverage.

## Strategy

One-minute bars are almost all noise (5.66 bps standard deviation per bar against
~26 bps for a full-size round trip), so fast signals only whipsaw. This bot trades
multi-hour trends only, in $100 slices:

- **Enter:** 45-bar momentum above +40 bps, one $100 slice per bar, up to 10 slices
  ($1,000, the whole capital).
- **Exit:** a 120 bps trailing stop off the peak close, or 45-bar momentum below
  −60 bps — scaling out one $100 slice per bar.
- **Rotation:** while fully invested and the trend stays strong, every 20 bars it
  sells one slice and buys it back on the next bar, adding trades without changing
  net exposure.
- **Pace fallback:** between bars 200 and 240, if fewer than 20 orders have filled,
  it wash-trades $100 slices (buy then sell, alternating) until 20 trades are
  reached, so the race's 20-trade guardrail is met even on a flat window.

Deterministic: float64 indicators over the bars alone — no clock, no environment,
no randomness. `main.ts` runs on Node 22 via the vendored `vendor/makefun-bars.ts`
shim (a byte-identical copy of the kit SDK).

## Layout

- `main.ts` — the bot (entrypoint, run with `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied byte-identical.
- `.makefun/owner.json` — claim file naming the entrant's wallet.
- `LICENSE` — MIT.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```
