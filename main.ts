// Mean-reversion bot for the make.fun BTC race (bars-replay/v1).
//
// Idea, in plain words: in a flat market the price keeps wandering away from
// its recent average and drifting back. This bot watches the rolling average
// and spread of the last 480 one-minute closes. When the price dips far below
// the average it buys a slice of its cash; if it dips further it buys another
// slice, at most three slices in one position. When the price recovers through
// the average and beyond it, it sells everything. If the price falls 5% below
// the average price it paid, it sells everything instead of holding through a
// crash. Long only, no leverage, fully deterministic.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// How many recent closes make up the rolling average and spread.
const LOOKBACK = 480;
// First slice buys when the close is this many spreads below the average;
// each further slice needs half a spread more of a dip.
const ENTRY_Z = -2.0;
const ENTRY_STEP = 0.5;
// Sell the whole position when the close is this many spreads above the average.
const EXIT_Z = 1.0;
// Each slice spends this share of the cash on hand.
const TRANCHE_NUM = 34n;
const TRANCHE_DEN = 100n;
const MAX_SLICES = 3;
// Crash guard: sell everything if the close is this far below the average
// price paid for the position.
const CRASH_NUM = 95n;
const CRASH_DEN = 100n;
// A buy must be at least 1 USDC (1,000,000 quote units).
const MIN_BUY_QUOTE_UNITS = 1_000_000n;
const MAX_SLIPPAGE_BPS = 100;

// Rolling closes in USDC, oldest first.
const closes: number[] = [];
// Slices bought in the position currently held (counted from filled buys).
let slices = 0;

function zScore(): number | null {
  if (closes.length < LOOKBACK) return null;
  const window = closes.slice(closes.length - LOOKBACK);
  let sum = 0;
  for (const c of window) sum += c;
  const mean = sum / LOOKBACK;
  let sq = 0;
  for (const c of window) {
    const d = c - mean;
    sq += d * d;
  }
  const sd = Math.sqrt(sq / LOOKBACK);
  if (!(sd > 0)) return null;
  return (window[window.length - 1] - mean) / sd;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Learn from the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') slices += 1;
      if (fill.side === 'sell') slices = 0;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    const close = Number(BigInt(bar.c)) / 100000;
    closes.push(close);
    const z = zScore();
    if (z === null) return [];

    const position = state.positions.get(SYMBOL);
    const qty = position?.qty ?? 0n;

    // Holding: sell everything on recovery above the average, or on the
    // crash guard (close 5% under the average price paid). Otherwise, a
    // deeper dip buys one more slice, up to three slices in one position.
    if (qty > 0n) {
      const cost = position?.cost ?? 0n;
      // Average price paid, USDC per BTC: cost is quote units (1e-6 USDC),
      // qty is units of 1e-8 BTC, so price = cost * 100 / qty.
      const avgCost = (Number(cost) * 100) / Number(qty);
      if (z >= EXIT_Z || close * Number(CRASH_DEN) <= avgCost * Number(CRASH_NUM)) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (slices < MAX_SLICES) {
        const needZ = ENTRY_Z - ENTRY_STEP * slices;
        if (z <= needZ) {
          const notional = (state.cash * TRANCHE_NUM) / TRANCHE_DEN;
          if (notional >= MIN_BUY_QUOTE_UNITS) {
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
      return [];
    }

    // Flat: no slices outstanding; the first slice buys on a deep dip.
    slices = 0;
    if (z > ENTRY_Z) return [];
    const notional = (state.cash * TRANCHE_NUM) / TRANCHE_DEN;
    if (notional < MIN_BUY_QUOTE_UNITS) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
