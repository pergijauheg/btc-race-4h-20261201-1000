// CBBTC 1-minute scalp bot — "TrailRider": EMA trend rider with chunk scalps.
//
// Strategy (written from scratch for btc-race-4h-20261201-1000):
//  - Ride the trend: buy a $600 core when the 8-bar EMA crosses above the
//    21-bar EMA of 1-minute closes, exit the whole position on a 0.60%
//    trailing stop from the highest close since entry.
//  - While riding, scalp $100 chunks: sell one chunk each time the close
//    rises 16 bps above the last chunk reference, and buy the chunk back
//    when the close dips 9 bps below its sell price. The core keeps riding
//    underneath, so the bot stays exposed to the drift while harvesting
//    small swings for trade count.
//  - Long only, at most one position, no leverage, no clock, no network,
//    no randomness: every decision is a pure function of the bars seen.
//    All arithmetic is integer (bigint) so two runs agree byte for byte.
//
// Fill discipline (v2): orders fill one bar after they are decided, and a
// fill can be rejected (below-min-notional, slippage, cash). State changes
// (peak, chunk ladder, sold stack) therefore happen ONLY when a fill is
// confirmed in the next batch, never when an order is merely sent. Chunk
// sell quantities are rounded UP so a $100 chunk is always worth at least
// $100 at the decision close (a truncated quantity is worth $99.99x and
// the harness rejects it as below_min_notional).
//
// Offline backtest on the kit dev window (1,440 bars, local simulator
// calibrated against the harness on buy-and-hold: +$25.32 vs +$25.315):
//   net PnL +$3.18, 101 trades, max drawdown 1.84%.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Sizes in micro-USDC (quote units, 6 decimals).
const CORE_NOTIONAL = 600_000_000n; // $600 core buy
const CHUNK_NOTIONAL = 100_000_000n; // $100 chunk buy / sell
const MIN_HOLD_VALUE = 200_000_000n; // keep at least $200 of position after a chunk sell
const MIN_NOTIONAL = 100_000_000n; // harness minimum per buy

// Basis points, as integer ratios over 10_000.
const TRAIL_BPS = 60; // 0.60% trailing stop from the peak close
const CHUNK_TP_BPS = 16; // sell a chunk 16 bps above the chunk reference
const CHUNK_DIP_BPS = 9; // buy a chunk back 9 bps below its sell price
const MAX_SLIPPAGE_BPS = 200; // 2% guard against gap fills

// Fixed-point scale for the EMAs (extra precision over the raw price scale).
const FP = 1000n;
const EMA_FAST_N = 8n;
const EMA_SLOW_N = 21n;

function bpsUp(price: bigint, bps: bigint): bigint {
  return (price * (10_000n + bps)) / 10_000n;
}

function bpsDown(price: bigint, bps: bigint): bigint {
  return (price * (10_000n - bps)) / 10_000n;
}

/** Quantity of the symbol worth at least `notional` quote units at `price`
 *  (rounded UP: a truncated quantity can fall under the $100 minimum). */
function qtyForNotional(price: bigint, notional: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  //       = qty * price / 10^7  (quote 6, qty 8, price 5)
  return (notional * 10_000_000n + price - 1n) / price;
}

type PendingKind = 'core' | 'chunkSell' | 'chunkBuy' | 'trailSell';

const bot = {
  // EMA state, fixed point.
  emaFast: 0n,
  emaSlow: 0n,
  prevFastAboveSlow: false,
  started: false,
  // Position state — changed only on confirmed fills.
  peak: 0n, // highest close since the core entry
  nextTp: 0n, // close level that triggers the next chunk sell (0 = none)
  sold: [] as bigint[], // chunk sell prices (decision closes), LIFO for buy-backs
  // Orders sent on the previous batch, awaiting their fill report.
  pending: new Map<string, { kind: PendingKind; refPrice: bigint }>(),

  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // --- 1. Confirm last batch's orders from this batch's fills. ---
    for (const fill of batch.fills) {
      const p = this.pending.get(fill.client_id);
      if (p === undefined) continue;
      this.pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: no state change
      if (p.kind === 'core') {
        this.peak = p.refPrice;
        this.nextTp = bpsUp(p.refPrice, BigInt(CHUNK_TP_BPS));
        this.sold = [];
      } else if (p.kind === 'chunkSell') {
        this.sold.push(p.refPrice);
        this.nextTp = bpsUp(p.refPrice, BigInt(CHUNK_TP_BPS));
      } else if (p.kind === 'chunkBuy') {
        this.sold.pop();
        this.nextTp = bpsUp(p.refPrice, BigInt(CHUNK_TP_BPS));
      } else if (p.kind === 'trailSell') {
        this.peak = 0n;
        this.nextTp = 0n;
        this.sold = [];
      }
    }

    // --- 2. Update the EMAs from this bar's close. ---
    const closeFp = close * FP;
    if (!this.started) {
      this.emaFast = closeFp;
      this.emaSlow = closeFp;
      this.started = true;
    } else {
      this.emaFast += ((closeFp - this.emaFast) * 2n) / (EMA_FAST_N + 1n);
      this.emaSlow += ((closeFp - this.emaSlow) * 2n) / (EMA_SLOW_N + 1n);
    }
    const fastAboveSlow = this.emaFast > this.emaSlow;
    const crossedUp = fastAboveSlow && !this.prevFastAboveSlow;
    this.prevFastAboveSlow = fastAboveSlow;

    // Never stack a new order on an unconfirmed one: fills arrive exactly
    // one batch later, so pending is always last batch's orders at most.
    if (this.pending.size > 0) return [];

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const id = `o${state.seq}`;

    // --- 3. Entry: EMA 8 crosses above EMA 21, flat. ---
    if (qty === 0n) {
      if (crossedUp) {
        const size = state.cash >= CORE_NOTIONAL ? CORE_NOTIONAL : state.cash;
        if (size >= MIN_NOTIONAL) {
          const clientId = `b${id}`;
          this.pending.set(clientId, { kind: 'core', refPrice: close });
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
        }
      }
      return [];
    }

    // --- 4. While holding: track the peak, then check exits. ---
    if (close > this.peak) this.peak = close;

    // Trailing stop: sell everything.
    if (close <= bpsDown(this.peak, BigInt(TRAIL_BPS))) {
      const clientId = `x${id}`;
      this.pending.set(clientId, { kind: 'trailSell', refPrice: close });
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
    }

    // Chunk sell: close at/above the next take-profit level, keep >= $200 held.
    if (this.nextTp > 0n && close >= this.nextTp) {
      const value = state.value(SYMBOL, qty, close);
      if (value > MIN_HOLD_VALUE) {
        const sellQty = qtyForNotional(close, CHUNK_NOTIONAL);
        if (sellQty > 0n && sellQty < qty) {
          const clientId = `c${id}`;
          this.pending.set(clientId, { kind: 'chunkSell', refPrice: close });
          return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
        }
      }
    }

    // Chunk buy-back: close dipped below the last chunk's sell price.
    if (this.sold.length > 0 && state.cash >= CHUNK_NOTIONAL) {
      const lastSold = this.sold[this.sold.length - 1]!;
      if (close <= bpsDown(lastSold, BigInt(CHUNK_DIP_BPS))) {
        const clientId = `r${id}`;
        this.pending.set(clientId, { kind: 'chunkBuy', refPrice: close });
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
      }
    }

    return [];
  },
};

await runBars(bot);
