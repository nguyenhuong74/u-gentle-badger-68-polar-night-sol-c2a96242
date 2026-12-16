// Polar Night — defensive momentum bot for agent-fun/bars-replay/v1.
//
// The scored window is 72 hourly bars of seven Solana symbols, long-only, and
// a prize requires beating the equal-weight buy-and-hold baseline. So this
// bot stays close to that baseline when the tape is friendly and steps into
// the dark (cash) when it is not:
//
//   1. Staged entry. First tradable bar: 55% of equity spread evenly over
//      every priced symbol. Six bars later, with a little history in hand,
//      top up toward the regime target using momentum-tilted weights. Two
//      tranches halve the cost of one unlucky opening print and guarantee
//      the trade count clears the guardrail without churn.
//   2. Score. Each symbol is scored on volatility-normalised 8h and 24h
//      returns, a Kaufman efficiency-ratio term (clean trends score higher
//      than chop covering the same distance), minus a penalty for sitting
//      far below its 24h high.
//   3. Adaptive trailing stops. A position exits when price falls a
//      volatility-scaled distance below its peak since entry (clamped to
//      2.8%..6%), or 7% below average cost. A stopped symbol rests 12 bars.
//   4. Slow rebalance every 8 bars with a 5%-of-equity no-trade band;
//      weights are inverse downside-volatility with a mild score tilt,
//      capped at 23% per symbol (harness cap is 25%).
//   5. Breadth + drawdown brake. Exposure follows both the median 12h
//      return and market breadth (share of symbols above their 12-bar
//      mean); if portfolio equity is more than 6% below its peak, target
//      exposure is cut by a third until it recovers. A position up over
//      14% on cost whose score has faded below zero is trimmed by half,
//      banking part of the move instead of round-tripping it.
//
// Deterministic: no clock, environment or randomness. No network, no
// secrets, Node 22 standard library only (plus the vendored protocol shim).

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_TRANCHE = 0.55; // fraction of equity deployed on bar one
const SECOND_TRANCHE_BAR = 6; // bars after entry to top up to target
const REBALANCE_EVERY = 8;
const NO_TRADE_BAND = 0.05; // fraction of equity
const MAX_WEIGHT = 0.23;
const COOLDOWN_BARS = 12;
const HARD_STOP = 0.07;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 700;

interface Series {
  closes: number[]; // normalised close prices (float, for signals only)
  peak: number; // highest close since the position was opened (0 = flat)
  cooldownUntil: number; // seq before which re-entry is banned
}

const series = new Map<string, Series>();
let entrySeq = -1; // seq of the first tradable batch we acted on
let tradesSent = 0;
let toppedUp = false; // second tranche done (it must not be skipped by a stop bar)
let equityPeak = 0; // highest equity seen, for the drawdown brake

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], peak: 0, cooldownUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

function ret(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const past = closes[n - 1 - lookback]!;
  return past > 0 ? closes[n - 1]! / past - 1 : 0;
}

/** Hourly return volatility over the last `window` bars (population stdev). */
function vol(closes: number[], window: number): number {
  const n = closes.length;
  const m = Math.min(window, n - 1);
  if (m < 2) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = n - m; i < n; i++) {
    const r = closes[i - 1]! > 0 ? closes[i]! / closes[i - 1]! - 1 : 0;
    rs.push(r);
    mean += r;
  }
  mean /= m;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.max(Math.sqrt(v / m), 0.0015);
}

/** Downside-only volatility: penalises symbols that fall in jumps. */
function downsideVol(closes: number[], window: number): number {
  const n = closes.length;
  const m = Math.min(window, n - 1);
  if (m < 2) return 0.01;
  let v = 0;
  let count = 0;
  for (let i = n - m; i < n; i++) {
    const r = closes[i - 1]! > 0 ? closes[i]! / closes[i - 1]! - 1 : 0;
    if (r < 0) {
      v += r * r;
      count++;
    }
  }
  if (count === 0) return 0.004;
  return Math.max(Math.sqrt(v / m), 0.0015);
}

/** Kaufman efficiency ratio over `window` bars: 1 = straight line, 0 = chop. */
function efficiency(closes: number[], window: number): number {
  const n = closes.length;
  const m = Math.min(window, n - 1);
  if (m < 2) return 0;
  let path = 0;
  for (let i = n - m; i < n; i++) path += Math.abs(closes[i]! - closes[i - 1]!);
  if (path <= 0) return 0;
  return Math.abs(closes[n - 1]! - closes[n - 1 - m]!) / path;
}

function score(s: Series): number {
  const c = s.closes;
  if (c.length < 9) return 0;
  const v = vol(c, 24);
  const r8 = ret(c, 8);
  const r24 = ret(c, Math.min(24, c.length - 1));
  const eff = efficiency(c, 16) * Math.sign(r24);
  const high24 = Math.max(...c.slice(-24));
  const offHigh = high24 > 0 ? c[c.length - 1]! / high24 - 1 : 0; // <= 0
  return (0.55 * r8) / (v * Math.sqrt(8)) + (0.45 * r24) / (v * Math.sqrt(24)) + 0.6 * eff + 2.0 * offHigh;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    // Record history first (also during warm-up, where orders are refused).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (px > 0) getSeries(bar.symbol).closes.push(px);
    }
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (symbols.length === 0) return [];
    if (entrySeq < 0) entrySeq = state.seq;
    const age = state.seq - entrySeq;
    const equity = Number(state.equity);
    equityPeak = Math.max(equityPeak, equity);
    const cash = Number(state.cash);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const orders: OrderInput[] = [];

    const heldQty = (symbol: string): bigint => state.positions.get(symbol)?.qty ?? 0n;
    const heldValue = (symbol: string): number => Number(state.value(symbol, heldQty(symbol)));
    const lastPx = (symbol: string): number => {
      const c = getSeries(symbol).closes;
      return c.length ? c[c.length - 1]! : 0;
    };

    // Track peaks for trailing stops; reset when flat.
    for (const symbol of symbols) {
      const s = getSeries(symbol);
      if (heldQty(symbol) > 0n) s.peak = Math.max(s.peak, lastPx(symbol));
      else s.peak = 0;
    }

    const pushBuy = (symbol: string, spend: number, cashLeft: { v: number }): void => {
      const room = Number(state.weightRoom(symbol));
      const amount = Math.floor(Math.min(spend, cashLeft.v, room));
      if (amount < Math.max(minNotional, equity * 0.004)) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft.v -= amount;
      tradesSent++;
    };
    const pushSellAll = (symbol: string): void => {
      const qty = heldQty(symbol);
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      tradesSent++;
    };

    // --- Tranche one: even spread, no signal needed. ---
    if (age === 0) {
      const cashLeft = { v: cash * 0.995 };
      const slice = (equity * FIRST_TRANCHE) / symbols.length;
      for (const symbol of symbols) pushBuy(symbol, slice, cashLeft);
      return orders;
    }

    // --- Hourly stop check (before any rebalance logic). ---
    const stopped = new Set<string>();
    for (const symbol of symbols) {
      if (heldQty(symbol) <= 0n) continue;
      const s = getSeries(symbol);
      const px = lastPx(symbol);
      if (px <= 0 || s.peak <= 0) continue;
      const trail = Math.min(0.06, Math.max(0.028, 3.2 * vol(s.closes, 24)));
      const cost = Number(state.positions.get(symbol)?.cost ?? 0n);
      const value = heldValue(symbol);
      const belowCost = cost > 0 ? value / cost - 1 : 0;
      if (px < s.peak * (1 - trail) || belowCost < -HARD_STOP) {
        pushSellAll(symbol);
        s.cooldownUntil = state.seq + COOLDOWN_BARS;
        s.peak = 0;
        stopped.add(symbol);
      }
    }
    if (orders.length > 0) return orders; // exits first; buys wait a bar

    // --- Rebalance / second tranche on cadence. ---
    // Note: no "late window" cutoff — the bot cannot know the window length,
    // and the no-trade band already prevents end-of-window churn.
    const isSecondTranche = !toppedUp && age >= SECOND_TRANCHE_BAR;
    if (!isSecondTranche && age % REBALANCE_EVERY !== 0) return [];
    if (isSecondTranche) toppedUp = true;

    // Market regime: median 12h return plus breadth above the 12-bar mean.
    const regime = median(symbols.map((s) => ret(getSeries(s).closes, Math.min(12, getSeries(s).closes.length - 1))));
    let above = 0;
    let counted = 0;
    for (const symbol of symbols) {
      const c = getSeries(symbol).closes;
      if (c.length < 12) continue;
      const mean12 = c.slice(-12).reduce((a, b) => a + b, 0) / 12;
      counted++;
      if (c[c.length - 1]! > mean12) above++;
    }
    const breadth = counted > 0 ? above / counted : 0.5;
    let exposure = regime > 0.02 ? 0.97 : regime > 0 ? 0.94 : regime > -0.03 ? 0.85 : 0.55;
    if (breadth >= 0.7) exposure = Math.min(0.97, exposure + 0.04);
    else if (breadth <= 0.25) exposure *= 0.75;

    // Drawdown brake: deep under the equity peak, carry less risk.
    equityPeak = Math.max(equityPeak, equity);
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    if (drawdown > 0.1) exposure *= 0.5;
    else if (drawdown > 0.06) exposure *= 0.67;

    // Candidate weights: inverse downside vol, tilted by score.
    const scored = symbols.map((symbol) => ({ symbol, sc: score(getSeries(symbol)) }));
    const weights = new Map<string, number>();
    let weightSum = 0;
    for (const { symbol, sc } of scored) {
      const s = getSeries(symbol);
      const held = heldQty(symbol) > 0n;
      // Cooldown rests a stopped symbol, unless its score has roared back.
      if (state.seq < s.cooldownUntil && !held && sc < 1.2) continue;
      if (!held && sc < 0.1 && !isSecondTranche) continue; // entries need a pulse
      if (held && sc < -1.1) continue; // dead weight: target zero, sold below
      const w = (1 / downsideVol(s.closes, 24)) * Math.exp(0.35 * Math.max(-1.5, Math.min(1.5, sc)));
      weights.set(symbol, w);
      weightSum += w;
    }
    if (weightSum <= 0) return [];

    const targets = new Map<string, number>();
    for (const [symbol, w] of weights) {
      targets.set(symbol, Math.min(MAX_WEIGHT, (exposure * w) / weightSum) * equity);
    }

    // Sells first (whole exits and trims), buys next bar if cash is short —
    // sell proceeds never fund same-bar buys in this harness.
    let soldAny = false;
    for (const symbol of symbols) {
      const value = heldValue(symbol);
      if (value <= 0) continue;
      const target = targets.get(symbol) ?? 0;
      if (target <= 0) {
        pushSellAll(symbol);
        getSeries(symbol).cooldownUntil = state.seq + 4;
        soldAny = true;
      } else if (
        // Take-profit trim: well up on cost but momentum has faded.
        Number(state.positions.get(symbol)?.cost ?? 0n) > 0 &&
        value / Number(state.positions.get(symbol)!.cost) > 1.14 &&
        score(getSeries(symbol)) < 0
      ) {
        const trimQty = heldQty(symbol) / 2n;
        if (trimQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          tradesSent++;
          soldAny = true;
        }
      } else if (value - target > equity * NO_TRADE_BAND) {
        const qty = heldQty(symbol);
        const trimFrac = (value - target) / value;
        const trimQty = (qty * BigInt(Math.floor(trimFrac * 10000))) / 10000n;
        if (trimQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          tradesSent++;
          soldAny = true;
        }
      }
    }
    if (soldAny && !isSecondTranche) return orders;

    const cashLeft = { v: cash * 0.995 };
    // Strongest scores get funded first if cash runs short.
    const byScore = [...targets.entries()].sort(
      (a, b) => score(getSeries(b[0])) - score(getSeries(a[0])),
    );
    for (const [symbol, target] of byScore) {
      const gap = target - heldValue(symbol);
      if (gap > equity * (isSecondTranche ? 0.015 : NO_TRADE_BAND)) pushBuy(symbol, gap, cashLeft);
    }
    void tradesSent;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
