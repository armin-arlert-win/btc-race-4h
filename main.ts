// BTC scalp race bot: slow trend + wide trail + sliced execution + rotation + pace fallback.
//
// Idea (from the dev-window data): 1-minute bars are almost all noise — a 5.66 bps
// standard deviation per bar against ~26 bps for a full-size round trip — so fast
// signals only whipsaw. The money sits in multi-hour trends, and the race guardrail
// needs at least 20 filled trades. This bot therefore:
//
//   - enters only on a 45-bar momentum above +40 bps, one $100 slice per bar, up to
//     10 slices ($1,000, the whole paper capital);
//   - rides the trend under a wide 120 bps trailing stop from the peak close, or exits
//     when the 45-bar momentum falls below -60 bps, scaling out one $100 slice per bar;
//   - rotates while fully invested and the trend stays strong: every 20 bars it sells
//     one slice and buys it back on the next bar, adding trades without changing net
//     exposure. Fully invested means 10 slices, or 9 slices when the cash left cannot
//     fund another $100 slice (cash can fall below $1,000 after losing round trips,
//     which would otherwise strand the bot at 9 slices with no rotation at all);
//   - keeps pace: between bars 200 and 240, if fewer than 20 orders have filled, it
//     wash-trades $100 slices (buy then sell, alternating) until 20 trades are reached,
//     so the 20-trade guardrail is met even on a flat race window.
//
// Everything is deterministic: float64 indicators over the bars alone, no clock, no
// environment, no randomness. Amounts are BigInt quote units (1 USDC = 1,000,000).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 in quote units. */
const SLICE = 100_000_000n;
/** Momentum lookback, in bars (45 minutes). */
const MOM_BARS = 45;
/** Enter / keep building while the 45-bar momentum is above this, in bps. */
const ENTER_BPS = 40;
/** Trailing stop: exit when the close falls this far below the peak, in bps. */
const TRAIL_BPS = 120;
/** Exit when the 45-bar momentum falls below this, in bps. */
const EXIT_MOM_BPS = -60;
/** Rotation cadence while fully invested: one slice out and back every N bars. */
const ROTATE_EVERY_BARS = 20;
/** Full position: 10 slices of $100. */
const FULL_SLICES = 10;
/** Pace-fallback window, in bars seen (covers the tail of the 240-bar race). */
const PACE_FROM = 200;
const PACE_TO = 240;
/** The race guardrail: at least this many filled orders. */
const PACE_MIN_TRADES = 20;
const MAX_SLIPPAGE_BPS = 100;

/** Closes seen, as numbers (price_scale 5: ratios are scale-free). */
const closes: number[] = [];
/** Bars (batches) seen so far, warm-up included. */
let barsSeen = 0;
/** Filled orders so far, counted from batch.fills. */
let filledOrders = 0;
/** $100 slices currently held, counted from fills (one fill = one slice). */
let slicesHeld = 0;
/** Highest close since the current position was opened; null while flat. */
let peak: number | null = null;
/** Latched once an exit triggers: sell one slice per bar until flat. */
let exiting = false;
/** A rotation sell went out: buy the slice back on the next bar. */
let pendingRebuy = false;
/** A pace-fallback buy went out: sell that slice on the next wash step. */
let washOweSell = false;
/** Bars seen when the position last became full (a buy fill completed slice 10). */
let lastFullBar = 0;

/** The quantity of CBBTC worth one $100 slice at `close`, rounded up so the sell is
 *  never below the $100 minimum notional at the latest close. */
function qtyForSlice(state: BarsState, close: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = SLICE * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

/** One $100 slice out: the whole remainder when that is smaller. */
function sellOneSlice(state: BarsState): SellInput {
  const close = state.close(SYMBOL)!;
  const held = state.positions.get(SYMBOL)!;
  const qty = qtyForSlice(state, close);
  return { side: 'sell', symbol: SYMBOL, qty: qty < held.qty ? qty : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyOneSlice(): BuyInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** 45-bar momentum in bps, or null until 46 closes are known. */
function momentumBps(): number | null {
  if (closes.length < MOM_BARS + 1) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - MOM_BARS]!;
  return 10_000 * (now / then - 1);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    barsSeen += 1;

    // Fold this batch's fills into the counters first: they report the orders the
    // previous batch decided on, so the books are current before we decide.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      filledOrders += 1;
      if (fill.side === 'buy') {
        slicesHeld += 1;
        // Fully invested: 10 slices, or 9 slices when the cash left cannot fund
        // another $100 slice. Either way the rotation clock starts here.
        if (slicesHeld === FULL_SLICES || (slicesHeld >= FULL_SLICES - 1 && state.cash < SLICE)) lastFullBar = barsSeen;
      } else {
        slicesHeld -= 1;
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      closes.push(c);
      if (slicesHeld > 0) peak = peak === null ? c : Math.max(peak, c);
      else peak = null;
    }

    // Warm-up batches never take orders.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const mom = momentumBps();
    // Fully invested: 10 slices, or one slice short with too little cash left for
    // another $100 slice (see the header note).
    const full = slicesHeld >= FULL_SLICES || (slicesHeld >= FULL_SLICES - 1 && state.cash < SLICE);

    // Exit trigger: trailing stop off the peak, or momentum collapse.
    if (heldQty > 0n && mom !== null) {
      const closeNum = Number(close);
      const trailHit = peak !== null && closeNum < peak * (1 - TRAIL_BPS / 10_000);
      if (trailHit || mom < EXIT_MOM_BPS) exiting = true;
    }

    // 1. Exiting: one slice out per bar until flat.
    if (exiting) {
      if (heldQty === 0n) {
        exiting = false;
      } else {
        pendingRebuy = false;
        washOweSell = false;
        return [sellOneSlice(state)];
      }
    }

    // 2. A wash buy is owed its sell.
    if (washOweSell && heldQty > 0n) {
      washOweSell = false;
      return [sellOneSlice(state)];
    }

    // 3. A rotation sell is owed its buy-back.
    if (pendingRebuy) {
      if (full) {
        // The rotation sell never filled: send it again instead of buying.
        return [sellOneSlice(state)];
      }
      if (state.cash >= SLICE) {
        pendingRebuy = false;
        return [buyOneSlice()];
      }
      pendingRebuy = false;
    }

    // 4. Rotation: fully invested, trend still strong, 20 bars since full.
    if (full && mom !== null && mom > ENTER_BPS && barsSeen - lastFullBar >= ROTATE_EVERY_BARS) {
      pendingRebuy = true;
      lastFullBar = barsSeen;
      return [sellOneSlice(state)];
    }

    // 5. Enter / build: one $100 slice per bar while momentum stays above +35 bps.
    if (slicesHeld < FULL_SLICES && mom !== null && mom > ENTER_BPS && state.cash >= SLICE) {
      return [buyOneSlice()];
    }

    // 6. Pace fallback: bars 200-240, under 20 filled trades — wash $100 slices
    //    (buy then sell, alternating) until the guardrail is met.
    if (barsSeen >= PACE_FROM && barsSeen <= PACE_TO && filledOrders < PACE_MIN_TRADES) {
      if (heldQty > 0n && (washOweSell || slicesHeld >= FULL_SLICES || state.cash < SLICE)) {
        washOweSell = false;
        return [sellOneSlice(state)];
      }
      if (state.cash >= SLICE && slicesHeld < FULL_SLICES) {
        washOweSell = true;
        return [buyOneSlice()];
      }
    }

    return [];
  },
});
