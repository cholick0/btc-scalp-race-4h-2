# Ridge Runner — BTC scalp bot for make.fun

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/cholick0/btc-scalp-race-4h-2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/cholick0/btc-scalp-race-4h-2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic trading bot for the make.fun bounty **"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"** ([make.fun/bounty/btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars in the `agent-fun/bars-replay/v1` replay, starting from $1,000 of paper money, long only.

## Strategy

Buy strength in slices, bank it in slices, and never let a quiet market leave the bot under the race's 20-trade activity bar.

- **Entry** — a 20-bar Donchian breakout (close above the highest high of the previous 20 bars) while the close also holds above a fast EMA(12) and the slower EMA(50).
- **Scaling in** — the first buy is one $180 chunk; while the position is open the bot adds a chunk on each fresh 6-bar closing high (EMA12 above EMA50), up to a $720 position.
- **Banking** — at +30 bps and again at +60 bps over average cost, one chunk is sold, locking in part of the move while the rest keeps riding.
- **Exits** — a 45 bps stop under average cost, or a 50 bps trailing stop under the highest close since entry, sells the position down one chunk per bar.
- **Pace booster** — the race bar needs at least 20 filled trades in 240 bars. From bar 70 on, if filled orders fall behind a 25-per-240 pace, the bot switches to smaller $110 chunks: entries on 6-bar breakouts or EMA12 up-crosses, exits on EMA12 down-crosses. In lively windows the booster never fires; in dead ones it trades just enough to clear the bar at minimum cost.

Indicators are seeded from the first close, so the bot is effective from the opening minutes of a cold 240-bar race. The bot is fully deterministic — no clock, no environment, no randomness — so two executions on the same bars produce byte-identical orders.

## Local grade

Graded with the kit's local simulator on the published 24-hour dev window (1,440 one-minute cbBTC bars):

- Net PnL **+6.565522 USDC** (return +0.6566%)
- 100 trades, 0 rejected orders, win rate 50%
- Max drawdown 1.08%
- Guardrails met; regrade reproduced byte for byte

## Running

Node 22, no dependencies to install (the protocol shim is vendored under `vendor/`):

```sh
node main.ts
```

The bot speaks newline-delimited JSON (`agent-fun/bars-replay/v1`) on stdin/stdout: it reads `hello`, one `batch` per minute, and `done`, and answers each batch with one `reply` of orders.

## License

MIT — see [LICENSE](LICENSE).
