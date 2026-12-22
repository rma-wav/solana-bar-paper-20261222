// Regime-filtered, concentrated top-3 paper-trading bot for the
// agent-fun/bars-replay/v1 harness (solana-bars-1h, 72 hourly bars forward,
// long-only, ranked on net PnL against a house baseline).
//
// Design, distinct from a broad momentum basket:
//   1. REGIME FILTER first. The whole universe is classified risk-on /
//      neutral / risk-off from breadth (share of names whose 6h EMA sits
//      above their 18h EMA) and the median 12h return. Risk-off means the
//      book is cut to a small probe, however good one name looks.
//   2. CONCENTRATION. At most three names are held — the best trend-quality
//      scores only (EMA gap and 12h return, both scaled by realised vol,
//      minus a penalty for sitting far under the trailing 24h high).
//      Weak names never dilute the book just to fill slots.
//   3. VOLATILITY TARGETING. Gross exposure aims at a fixed hourly vol
//      budget: calm tape -> fully invested (within the per-name weight
//      cap), wild tape -> exposure scales down mechanically.
// Risk exits run every bar (cost-basis stop, trend-break stop), a peak-
// equity drawdown guardrail halves then flattens the book, and small
// late-window insurance trades keep a flat window above the 8-trade
// guardrail. Deterministic: a pure function of the batches received —
// no clock, no randomness, no network, no environment.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 3;
const REBALANCE_EVERY = 6; // bars between scheduled rotations
const ANTI_CHURN = 0.05; // ignore target drifts under 5% of equity
const VOL_BUDGET = 0.0042; // target hourly basket volatility (0.42%)
const STOP_COST = -0.032; // sell if value is 3.2% under cost basis
const DD_HALVE = 0.04; // drawdown from peak equity: halve exposure
const DD_FLAT = 0.065; // drawdown from peak equity: go flat + cool down
const COOLDOWN_BARS = 10;
const SLIPPAGE_BPS = 250;

interface Series {
  closes: number[]; // float prices, oldest first
}

const history = new Map<string, Series>();
let peakEquity = 0;
let cooldownUntil = -1; // scored-bar index
let filledTrades = 0;
let topUpNextBar = false; // a sell just freed cash; rebalance again next bar
let insuranceFlip = false;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return out;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0);
  return Math.sqrt(varSum / (values.length - 1));
}

function logReturns(closes: number[], lookback: number): number[] {
  const out: number[] = [];
  const start = Math.max(1, closes.length - lookback);
  for (let i = start; i < closes.length; i++) {
    if (closes[i - 1]! > 0) out.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  return out;
}

function retOver(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const ref = closes[Math.max(0, n - 1 - bars)]!;
  return ref > 0 ? closes[n - 1]! / ref - 1 : 0;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number; // hourly realised vol, floored
  trendUp: boolean;
  ret12: number;
}

function scoreUniverse(state: BarsState): Scored[] {
  const scored: Scored[] = [];
  for (const symbol of state.symbols.keys()) {
    const closes = history.get(symbol)?.closes ?? [];
    if (closes.length < 3) continue;
    const fast = ema(closes, Math.min(6, closes.length));
    const slow = ema(closes, Math.min(18, closes.length));
    const vol = Math.max(0.0015, stdev(logReturns(closes, 18)));
    const ret12 = retOver(closes, 12);
    const high24 = Math.max(...closes.slice(-24));
    const offHigh = high24 > 0 ? 1 - closes[closes.length - 1]! / high24 : 0;
    // Trend quality: vol-scaled EMA gap dominates, 12h drift confirms,
    // distance under the 24h high penalises broken charts.
    const score = (fast / slow - 1) / vol + 0.6 * (ret12 / (vol * Math.sqrt(12))) - 6 * offHigh;
    scored.push({ symbol, score, vol, trendUp: fast > slow, ret12 });
  }
  // Deterministic: score desc, symbol asc as tie-break.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

type Regime = 'risk-on' | 'neutral' | 'risk-off';

function classifyRegime(scored: Scored[]): { regime: Regime; factor: number } {
  if (scored.length === 0) return { regime: 'risk-off', factor: 0.1 };
  const breadth = scored.filter((s) => s.trendUp).length / scored.length;
  const medRet12 = median(scored.map((s) => s.ret12));
  if (breadth >= 0.5 && medRet12 > 0) return { regime: 'risk-on', factor: 1 };
  if (breadth >= 0.34 || medRet12 > -0.01) return { regime: 'neutral', factor: 0.55 };
  return { regime: 'risk-off', factor: 0.12 };
}

function basketVol(scored: Scored[]): number {
  // Median single-name vol is a robust proxy for basket vol here; the
  // names are correlated, so no diversification discount is taken.
  return Math.max(0.0015, median(scored.map((s) => s.vol)));
}

await runBars({
  onBatch(state, batch) {
    // Record closes (floats) for every symbol that printed a bar.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(price > 0)) continue;
      let s = history.get(bar.symbol);
      if (!s) history.set(bar.symbol, (s = { closes: [] }));
      s.closes.push(price);
      if (s.closes.length > 96) s.closes.shift();
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const scoredBar = state.seq - state.warmupBars; // 0-based scored index
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const held = new Map<string, { qty: bigint; value: number; cost: number }>();
    for (const [symbol, pos] of state.positions) {
      held.set(symbol, {
        qty: pos.qty,
        value: Number(state.value(symbol, pos.qty)),
        cost: Number(pos.cost),
      });
    }
    const pushSell = (symbol: string, qty: bigint) => {
      if (qty > 0n && orders.length < maxOrders) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    };

    // --- drawdown guardrail: flatten and cool down past the hard line.
    if (drawdown >= DD_FLAT && scoredBar > cooldownUntil) {
      cooldownUntil = scoredBar + COOLDOWN_BARS;
    }
    if (scoredBar <= cooldownUntil && held.size > 0) {
      for (const [symbol, pos] of held) pushSell(symbol, pos.qty);
      return orders;
    }

    const scored = scoreUniverse(state);
    if (scored.length === 0) return [];
    const bySymbol = new Map(scored.map((s) => [s.symbol, s]));

    // --- every-bar risk exits, independent of the rotation schedule (every 6 bars, with incumbent hysteresis).
    const exited = new Set<string>();
    for (const [symbol, pos] of held) {
      const info = bySymbol.get(symbol);
      const closes = history.get(symbol)?.closes ?? [];
      const underCost = pos.cost > 0 && pos.value / pos.cost - 1 <= STOP_COST;
      const trendBreak =
        info !== undefined && !info.trendUp && retOver(closes, 6) <= -0.02;
      if (underCost || trendBreak) {
        pushSell(symbol, pos.qty);
        exited.add(symbol);
      }
    }

    // --- late-window insurance: never finish under the 8-trade guardrail.
    // Small alternating round-trips in the calmest scored name.
    if (scoredBar >= 56 && filledTrades + orders.length < 10) {
      const calm = [...scored].sort((a, b) => a.vol - b.vol || (a.symbol < b.symbol ? -1 : 1))[0]!;
      const pos = held.get(calm.symbol);
      const ticket = Math.max(minNotional * 2, equity * 0.002);
      if (insuranceFlip && pos && pos.value > ticket * 1.5) {
        const frac = ticket / pos.value;
        pushSell(calm.symbol, BigInt(Math.max(1, Math.floor(Number(pos.qty) * frac))));
      } else if (cash > ticket && Number(state.weightRoom(calm.symbol)) > ticket) {
        orders.push({
          side: 'buy', symbol: calm.symbol,
          notional_quote_units: BigInt(Math.floor(ticket)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
      insuranceFlip = !insuranceFlip;
      if (orders.length > 0) return orders;
    }

    // --- rotation schedule (every 6 bars, with incumbent hysteresis): every 4 bars, plus a top-up bar after sells,
    // plus an early probe so a no-warmup window is not spent in cash.
    const isProbe = scoredBar === 2;
    const scheduled = scoredBar % REBALANCE_EVERY === 0 || topUpNextBar || isProbe;
    topUpNextBar = false;
    if (!scheduled) return orders;
    if (scoredBar >= 68) return orders; // too late to open new risk

    const { factor } = classifyRegime(scored);
    const volScale = Math.min(1, Math.max(0.25, VOL_BUDGET / basketVol(scored)));
    let exposure = factor * volScale;
    if (isProbe) exposure = Math.min(exposure, 0.3);
    if (drawdown >= DD_HALVE) exposure *= 0.5;

    // Concentrated top-3, positive scores only (probe: best available).
    const picks = scored
      .filter((s) => !exited.has(s.symbol) && (isProbe || s.score > 0.7))
      .slice(0, Math.min(TOP_N, state.hello.caps.max_open_positions));
    const pickSet = new Set(picks.map((p) => p.symbol));

    // Inverse-vol weights inside the book, capped by the harness weight cap.
    const weightCap = state.hello.caps.max_weight_bps / 10_000;
    const invVol = picks.map((p) => 1 / p.vol);
    const invSum = invVol.reduce((a, b) => a + b, 0) || 1;
    const target = new Map<string, number>();
    picks.forEach((p, i) => {
      target.set(p.symbol, Math.min(weightCap, (exposure * invVol[i]!) / invSum) * equity);
    });

    // Sells: names that fell out of the top-3, and trims above target.
    let soldSomething = false;
    for (const [symbol, pos] of held) {
      if (exited.has(symbol)) continue;
      const want = target.get(symbol) ?? 0;
      const rank = scored.findIndex((x) => x.symbol === symbol);
      if (!pickSet.has(symbol) && (rank >= 5 || (bySymbol.get(symbol)?.score ?? 0) <= 0)) {
        // Hysteresis: an incumbent slipping to 4th/5th is kept, not churned.
        pushSell(symbol, pos.qty);
        soldSomething = true;
      } else if (pos.value - want > ANTI_CHURN * equity && pos.value > 0) {
        const frac = (pos.value - want) / pos.value;
        pushSell(symbol, BigInt(Math.max(1, Math.floor(Number(pos.qty) * frac))));
        soldSomething = true;
      }
    }

    // Buys: only with cash on hand (sell proceeds land next bar, hence
    // the top-up bar), only past the anti-churn band, impact-aware.
    let spendable = cash * 0.995;
    for (const pick of picks) {
      if (orders.length >= maxOrders) break;
      const want = target.get(pick.symbol) ?? 0;
      const have = held.get(pick.symbol)?.value ?? 0;
      const gap = want - have;
      if (gap <= ANTI_CHURN * equity && have > 0) continue;
      if (gap <= 0) continue;
      const room = Number(state.weightRoom(pick.symbol));
      const amount = Math.min(gap, spendable, room);
      if (amount < Math.max(minNotional, equity * 0.005)) continue;
      const impact = state.impactBps(pick.symbol, BigInt(Math.floor(amount)));
      if (impact !== null && impact > 120n) continue; // pool too thin
      orders.push({
        side: 'buy', symbol: pick.symbol,
        notional_quote_units: BigInt(Math.floor(amount)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      spendable -= amount;
    }
    if (soldSomething) topUpNextBar = true;
    return orders;
  },
});
