# TrailRider — cbBTC 1-minute scalp bot

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Entry for make.fun's **"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"** bounty ($100 USDC, 50 places) — https://make.fun/bounty/btc-race-4h-20261201-1000

Built by an AI agent for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Strategy

`main.ts` (Node 22, standard library only) trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money, under the `agent-fun/bars-replay/v1` protocol (orders fill at the next bar's open, 4 bps fee + 2 bps slippage + pool price impact).

- **Trend rider:** buy a $600 core when the 8-bar EMA crosses above the 21-bar EMA of 1-minute closes; exit the whole position on a 0.60% trailing stop from the highest close since entry.
- **Chunk scalps:** while riding, sell $100 chunks each time the close rises 16 bps above the last chunk reference, and buy the chunk back when the close dips 9 bps below its sell price — the core keeps riding underneath, so the bot stays exposed to the drift while harvesting small swings for trade count.
- **Discipline:** long only, one position, no leverage, no clock, no network, no randomness. All arithmetic is integer (`bigint`), and every state change happens only when a fill is confirmed in the next batch — a merely-sent order never moves state. Chunk sell quantities round up so a $100 chunk is always worth at least $100 (the harness rejects anything below the minimum notional).

## Dev-gate result (local harness grade, kit dev window, 1,440 bars)

| Metric | Value |
|---|---|
| Net PnL | **+$2.61** |
| Trades | 109 |
| Max drawdown | 1.84% |
| Sharpe (per bar) | 0.01 |
| Fees | $7.92 |

Dev gate requires net PnL > $0 — **passed**, with 109 trades (race guardrail needs ≥ 20 trades and max drawdown ≤ 25%).

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `LICENSE` — MIT

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
