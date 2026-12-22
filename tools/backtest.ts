// Synthetic backtest for the regime-filtered top-3 bot. Spawns main.ts and
// speaks the real agent-fun/bars-replay/v1 line protocol over generated
// hourly tapes (rising / falling / chopping / crash-recover / flat, several
// seeds each, some with a 24-bar warm-up). Fills land at the next bar's
// open with 10 bps fees, 5 bps slippage and constant-product pool impact.
// Reports PnL vs equal-weight buy-and-hold, filled trades, worst drawdown,
// and checks byte-identical replies on a duplicate run per regime.
//
//   node tools/backtest.ts

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SYMBOLS = ['BONK', 'JUP', 'ORCA', 'PYTH', 'RAY', 'SOL', 'WIF'];
const SCORED = 72;
const CAPITAL = 10_000_000_000n; // $10,000, 6 decimals
const SCALE = 6;
const DEPTH = 2_500_000_000_000n; // ~$2.5M per hop, raw units

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface Tape { regime: string; drift: number; vol: number; seed: number; warmup: number }
const REGIMES = [
  { regime: 'rising', drift: 0.0045, vol: 0.006 },
  { regime: 'falling', drift: -0.0045, vol: 0.006 },
  { regime: 'chopping', drift: 0, vol: 0.0085 },
  { regime: 'crash-recover', drift: 0.001, vol: 0.0095 },
  { regime: 'flat', drift: 0, vol: 0.0012 },
];
const TAPES: Tape[] = [];
for (const r of REGIMES) {
  for (const seed of [7, 19, 41, 67]) TAPES.push({ ...r, seed: seed + r.regime.length * 131, warmup: 0 });
  TAPES.push({ ...r, seed: 103 + r.regime.length * 131, warmup: 24 });
}

function makeCloses(tape: Tape): Map<string, bigint[]> {
  const rand = rng(tape.seed);
  const total = SCORED + tape.warmup;
  const basket: number[] = [];
  for (let i = 0; i < total; i++) {
    let drift = tape.drift;
    if (tape.regime === 'crash-recover') drift = i < tape.warmup + 28 ? -0.0065 : 0.0055;
    basket.push(drift + (rand() * 2 - 1) * tape.vol);
  }
  const out = new Map<string, bigint[]>();
  for (const symbol of SYMBOLS) {
    const beta = 0.65 + rand() * 0.9;
    let price = 40 + rand() * 120;
    const closes: bigint[] = [];
    for (let i = 0; i < total; i++) {
      price *= Math.exp(basket[i]! * beta + (rand() * 2 - 1) * tape.vol * 0.75);
      closes.push(BigInt(Math.max(1, Math.round(price * 10 ** SCALE))));
    }
    out.set(symbol, closes);
  }
  return out;
}

interface Result { pnl: number; trades: number; maxDD: number; replies: string }

async function runTape(tape: Tape): Promise<Result> {
  const closes = makeCloses(tape);
  const total = SCORED + tape.warmup;
  const child = spawn('node', ['main.ts'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const iter = lines[Symbol.asyncIterator]();

  let cash = CAPITAL;
  const qty = new Map(SYMBOLS.map((s) => [s, 0n]));
  const cost = new Map(SYMBOLS.map((s) => [s, 0n]));
  let pending: { side: string; symbol: string; amount: bigint; client_id: string }[] = [];
  let trades = 0;
  let peak = Number(CAPITAL);
  let maxDD = 0;
  const replyLog: string[] = [];

  const valueAt = (s: string, bar: number) => (qty.get(s)! * closes.get(s)![bar]!) / 10n ** BigInt(SCALE);
  const equityAt = (bar: number) => cash + SYMBOLS.reduce((a, s) => a + valueAt(s, bar), 0n);
  const accountAt = (bar: number) => ({
    cash_quote_units: cash.toString(),
    positions: SYMBOLS.filter((s) => qty.get(s)! > 0n).map((s) => ({
      symbol: s, qty: qty.get(s)!.toString(), cost_quote_units: cost.get(s)!.toString(),
    })),
    equity_quote_units: equityAt(bar).toString(),
  });

  child.stdin.write(JSON.stringify({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '42',
    symbols: SYMBOLS.map((symbol) => ({
      symbol, mint: 'So11111111111111111111111111111111111111112',
      price_scale: SCALE, qty_scale: 6,
    })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
    ...(tape.warmup > 0 ? { warmup_bars: tape.warmup } : {}),
  }) + '\n');

  for (let bar = 0; bar < total; bar++) {
    const fills: Record<string, unknown>[] = [];
    for (const order of pending) {
      const open = closes.get(order.symbol)![Math.max(0, bar - 1)]!;
      const impact = Number(order.amount) / Number(DEPTH);
      if (order.side === 'buy' && order.amount <= cash && order.amount > 0n) {
        const fee = (order.amount * 10n) / 10000n;
        const eff = Number(open) * (1 + 0.0005 + impact);
        const bought = BigInt(Math.floor((Number(order.amount - fee) / eff) * 1e6));
        qty.set(order.symbol, qty.get(order.symbol)! + bought);
        cost.set(order.symbol, cost.get(order.symbol)! + order.amount);
        cash -= order.amount;
        trades++;
        fills.push({
          client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled',
          reason: null, decided_bar: bar - 1, fill_bar: bar, price: open.toString(),
          qty: bought.toString(), notional_quote_units: order.amount.toString(),
          fee_quote_units: fee.toString(),
        });
      } else if (order.side === 'sell' && order.amount > 0n && order.amount <= qty.get(order.symbol)!) {
        const gross = (order.amount * open) / 10n ** BigInt(SCALE);
        const proceeds = BigInt(Math.floor(Number(gross) * (1 - 0.0005 - impact)));
        const fee = (proceeds * 10n) / 10000n;
        const heldQty = qty.get(order.symbol)!;
        cost.set(order.symbol, heldQty > 0n
          ? (cost.get(order.symbol)! * (heldQty - order.amount)) / heldQty : 0n);
        qty.set(order.symbol, heldQty - order.amount);
        cash += proceeds - fee;
        trades++;
        fills.push({
          client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled',
          reason: null, decided_bar: bar - 1, fill_bar: bar, price: open.toString(),
          qty: order.amount.toString(), notional_quote_units: gross.toString(),
          fee_quote_units: fee.toString(),
        });
      }
    }
    pending = [];
    if (bar >= tape.warmup) {
      const eq = Number(equityAt(bar));
      peak = Math.max(peak, eq);
      maxDD = Math.max(maxDD, (peak - eq) / peak);
    }
    child.stdin.write(JSON.stringify({
      type: 'batch', seq: bar, t: bar * 3_600_000,
      bars: SYMBOLS.map((symbol) => {
        const c = closes.get(symbol)![bar]!;
        return {
          symbol, t: bar * 3_600_000, o: c.toString(), h: c.toString(), l: c.toString(),
          c: c.toString(), v: null, o_depth: [DEPTH.toString()], c_depth: [DEPTH.toString()],
        };
      }),
      fills, account: accountAt(bar),
    }) + '\n');
    const reply = await iter.next();
    const text = String(reply.value);
    replyLog.push(text);
    const parsed = JSON.parse(text) as { orders: Record<string, string>[] };
    if (bar < total - 1 && bar >= tape.warmup) {
      pending = parsed.orders.map((o) => ({
        side: o.side!, symbol: o.symbol!,
        amount: BigInt(o.side === 'buy' ? o.notional_quote_units! : o.qty!),
        client_id: o.client_id!,
      }));
    }
  }
  child.stdin.write(JSON.stringify({
    type: 'done', seq: total, reason: 'end_of_data', account: accountAt(total - 1),
  }) + '\n');
  child.stdin.end();
  await new Promise<void>((resolve) => child.on('exit', () => resolve()));

  let final = cash;
  for (const s of SYMBOLS) final += (valueAt(s, total - 1) * 9985n) / 10000n;
  return { pnl: Number(final - CAPITAL) / 1e6, trades, maxDD, replies: replyLog.join('\n') };
}

function buyAndHold(tape: Tape): number {
  const closes = makeCloses(tape);
  let pnl = 0;
  for (const s of SYMBOLS) {
    const start = Number(closes.get(s)![tape.warmup]!);
    const end = Number(closes.get(s)![tape.warmup + SCORED - 1]!);
    pnl += (10_000 / SYMBOLS.length) * (end / start - 1) * 0.998;
  }
  return pnl;
}

let grandBot = 0;
let grandBH = 0;
let minTrades = Infinity;
let worstDD = 0;
for (const regime of REGIMES) {
  const tapes = TAPES.filter((t) => t.regime === regime.regime);
  let bot = 0; let bh = 0; let dd = 0; let tr = 0;
  for (const tape of tapes) {
    const r = await runTape(tape);
    bot += r.pnl; bh += buyAndHold(tape); dd = Math.max(dd, r.maxDD); tr += r.trades;
    minTrades = Math.min(minTrades, r.trades);
    worstDD = Math.max(worstDD, r.maxDD);
    console.log(
      `  ${tape.regime} seed=${tape.seed} warmup=${tape.warmup}: bot $${r.pnl.toFixed(2)} ` +
      `vs BH $${buyAndHold(tape).toFixed(2)}, ${r.trades} trades, maxDD ${(r.maxDD * 100).toFixed(2)}%`,
    );
  }
  grandBot += bot; grandBH += bh;
  console.log(
    `${regime.regime}: bot $${bot.toFixed(2)} vs BH $${bh.toFixed(2)} over ${tapes.length} tapes, ` +
    `avg ${(tr / tapes.length).toFixed(1)} trades, worst maxDD ${(dd * 100).toFixed(2)}%`,
  );
  const a = await runTape(tapes[0]!);
  const b = await runTape(tapes[0]!);
  console.log(`  deterministic (${regime.regime}): ${a.replies === b.replies}`);
  if (a.replies !== b.replies) process.exitCode = 1;
}
console.log(
  `TOTAL: bot $${grandBot.toFixed(2)} vs BH $${grandBH.toFixed(2)}, ` +
  `min trades/tape ${minTrades}, worst maxDD ${(worstDD * 100).toFixed(2)}%`,
);
