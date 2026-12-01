// Ridge Runner — a chunked breakout scalp bot for cbBTC on 1-minute bars.
//
// Core idea: buy strength in slices, bank it in slices, and never let a quiet
// market leave the bot under the race's 20-trade activity bar.
//
//   Entry      A 20-bar Donchian breakout (close above the highest high of the
//              previous 20 bars) while the close also holds above a fast
//              EMA(12) and the slower EMA(50), so entries only fire with the
//              short trend already pointing up.
//   Scaling    The first buy is one $180 chunk. While the position is open the
//              bot adds another chunk on each fresh 6-bar closing high (EMA12
//              above EMA50), up to a $720 position — roughly four chunks.
//   Banking    At +30 bps and again at +60 bps over average cost, one chunk is
//              sold, locking in part of the move while the rest keeps riding.
//   Exits      A 45 bps stop under average cost, or a 50 bps trailing stop
//              under the highest close since entry, sells the position down
//              one chunk per bar.
//   Pace       The race bar needs at least 20 filled trades in 240 bars. From
//              bar 70 on, if filled orders fall behind a 25-per-240 pace, the
//              bot switches to smaller $110 chunks: entries on 6-bar breakouts
//              or EMA12 up-crosses, exits on EMA12 down-crosses. In lively
//              windows the booster never fires; in dead ones it trades just
//              enough to clear the bar at minimum cost.
//
// Fully deterministic: no clock, no environment, no randomness — the same bars
// always produce the same orders. Indicators are seeded from the first close,
// so the bot is effective from the opening minutes of a cold 240-bar race.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

const BREAKOUT_BARS = 20;
const BOOST_BREAKOUT_BARS = 6;
const FAST_EMA = 12;
const SLOW_EMA = 50;
const CONTINUATION_BARS = 5;

const CHUNK = 180_000_000n; // $180 in quote units (6 decimals)
const BOOST_CHUNK = 110_000_000n; // $110
const MAX_POSITION = 720_000_000n; // $720
const MIN_BUY = 100_000_000n; // the contest's $100 minimum buy

const STOP_BPS = 45;
const TRAIL_BPS = 50;
const TP1_BPS = 30;
const TP2_BPS = 60;

const BOOST_FROM_BAR = 70;
const BOOST_UNTIL_BAR = 240;
const PACE_TARGET = 25; // filled orders per 240 bars the booster aims for

const MAX_SLIPPAGE_BPS = 1000;

// Scales from hello (defaults match the frozen universe; onHello overwrites).
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

// Indicator state.
const highs: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let seeded = false;
let prevAbove = false;

// Position state, tracked from fills.
let barIndex = -1; // scored bars seen so far, 0-based
let filledOrders = 0;
let qtyHeld = 0; // CBBTC units (float)
let avgCost = 0; // USDC per unit
let peakClose = 0; // highest close since the position opened
let tp1Done = false;
let tp2Done = false;

function priceOf(raw: string): number {
  return Number(BigInt(raw)) / 10 ** priceScale;
}

function qtyOf(raw: string): number {
  return Number(BigInt(raw)) / 10 ** qtyScale;
}

function applyFills(state: BarsState, batch: Batch): void {
  const wasOpen = qtyHeld > 0;
  let firstBuyPrice = 0;
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
    filledOrders++;
    const q = qtyOf(f.qty);
    const p = priceOf(f.price);
    if (f.side === 'buy') {
      if (qtyHeld <= 0) {
        qtyHeld = q;
        avgCost = p;
        firstBuyPrice = p;
      } else {
        avgCost = (avgCost * qtyHeld + p * q) / (qtyHeld + q);
        qtyHeld += q;
      }
    } else {
      qtyHeld -= q;
    }
  }
  // The account in state is authoritative: resync the held quantity from it so
  // float drift in the fill arithmetic can never leave a stale peak or average
  // cost behind after the position closes, or hide a fresh position's reset.
  const heldRaw = state.positions.get(SYMBOL)?.qty ?? 0n;
  qtyHeld = heldRaw > 0n ? qtyOf(heldRaw.toString()) : 0;
  if (qtyHeld > 0 && !wasOpen) {
    peakClose = firstBuyPrice > 0 ? firstBuyPrice : avgCost;
    tp1Done = false;
    tp2Done = false;
  } else if (qtyHeld <= 0) {
    avgCost = 0;
    peakClose = 0;
    tp1Done = false;
    tp2Done = false;
  }
}

function buyChunk(state: BarsState, chunkNotional: bigint): OrderInput | null {
  let amount = chunkNotional;
  if (amount > state.cash) amount = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (amount > room) amount = room;
  if (amount < MIN_BUY) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellChunk(state: BarsState, close: number, chunkNotional: bigint): OrderInput | null {
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held <= 0n) return null;
  const posValue = state.value(SYMBOL, held);
  let sellQty: bigint;
  if (posValue <= (chunkNotional * 13n) / 10n) {
    sellQty = held; // last slice: empty the position
  } else {
    const units = (Number(chunkNotional) / 10 ** quoteScale / close) * 1.02;
    sellQty = BigInt(Math.floor(units * 10 ** qtyScale));
    if (sellQty <= 0n || sellQty > held) sellQty = held;
  }
  return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function one(order: OrderInput | null): OrderInput[] {
  return order === null ? [] : [order];
}

await runBars({
  onHello(state) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) {
      priceScale = sym.price_scale;
      qtyScale = sym.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state, batch) {
    applyFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // a minute with no bar: sit this one out

    const close = priceOf(bar.c);
    const high = priceOf(bar.h);

    if (!seeded) {
      emaFast = close;
      emaSlow = close;
      seeded = true;
    } else {
      emaFast = close * (2 / (FAST_EMA + 1)) + emaFast * (1 - 2 / (FAST_EMA + 1));
      emaSlow = close * (2 / (SLOW_EMA + 1)) + emaSlow * (1 - 2 / (SLOW_EMA + 1));
    }
    const above = close > emaFast;
    const crossUp = above && !prevAbove;
    const crossDn = !above && prevAbove;
    prevAbove = above;

    if (state.warmingUp) {
      highs.push(high);
      return [];
    }

    barIndex++;
    const t = barIndex;
    const boosting =
      t >= BOOST_FROM_BAR && t <= BOOST_UNTIL_BAR && filledOrders < (PACE_TARGET * t) / 240 - 0.5;

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    let orders: OrderInput[] = [];

    if (held > 0n) {
      if (close > peakClose) peakClose = close;
      const chgBps = avgCost > 0 ? (close / avgCost - 1) * 10000 : 0;
      const dropBps = peakClose > 0 ? (close / peakClose - 1) * 10000 : 0;
      const posValue = state.value(SYMBOL, held);

      if (chgBps <= -STOP_BPS || dropBps <= -TRAIL_BPS) {
        orders = one(sellChunk(state, close, CHUNK));
      } else if (boosting && crossDn) {
        orders = one(sellChunk(state, close, BOOST_CHUNK));
      } else if (chgBps >= TP2_BPS && !tp2Done && posValue > (CHUNK * 3n) / 2n) {
        tp2Done = true;
        orders = one(sellChunk(state, close, CHUNK));
      } else if (chgBps >= TP1_BPS && !tp1Done && posValue > (CHUNK * 3n) / 2n) {
        tp1Done = true;
        orders = one(sellChunk(state, close, CHUNK));
      } else {
        const prevHighs = highs.slice(-CONTINUATION_BARS);
        const continuation =
          above &&
          emaFast > emaSlow &&
          t >= CONTINUATION_BARS + 1 &&
          prevHighs.length === CONTINUATION_BARS &&
          close >= Math.max(...prevHighs);
        if (posValue < MAX_POSITION - CHUNK / 2n && (continuation || (boosting && crossUp))) {
          orders = one(buyChunk(state, boosting ? BOOST_CHUNK : CHUNK));
        }
      }
    } else {
      const nin = boosting ? BOOST_BREAKOUT_BARS : BREAKOUT_BARS;
      if (t >= nin && highs.length >= nin) {
        const prevHighs = highs.slice(-nin);
        const breakout = close > Math.max(...prevHighs);
        if (breakout && above && (close > emaSlow || boosting)) {
          orders = one(buyChunk(state, boosting ? BOOST_CHUNK : CHUNK));
        } else if (boosting && crossUp) {
          orders = one(buyChunk(state, BOOST_CHUNK));
        }
      }
    }

    highs.push(high);
    return orders;
  },
});
