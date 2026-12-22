# solana-bar-paper-20261222

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/rma-wav/solana-bar-paper-20261222/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/rma-wav/solana-bar-paper-20261222/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Regime-filtered, concentrated top-3 paper-trading bot for the
bars-replay/v1 harness (solana-bars-1h, 72 hourly bars forward, long-only,
$10,000 paper USDC, ranked on net PnL against the house baseline).

Three ideas, in order. First a regime filter: the universe is classified
risk-on / neutral / risk-off from breadth (share of names with their 6h EMA
above their 18h EMA) and the median 12h return, and risk-off cuts the book
to a small probe however good one name looks. Second, concentration: at
most three names are held, chosen by trend quality (volatility-scaled EMA
gap plus 12h drift, penalised for sitting far under the trailing 24h high),
with incumbent hysteresis so a holding slipping to fourth is kept rather
than churned. Third, volatility targeting: gross exposure aims at a fixed
hourly vol budget, so calm tape runs fully invested (within the per-name
weight cap) and wild tape scales down mechanically. Rotations run every
6 bars behind a 5% anti-churn band, with a top-up bar after sells free
cash; every-bar exits cut a name 3.2% under its cost basis or breaking
trend hard; a peak-equity drawdown guardrail halves exposure at 4% and
flattens with a 10-bar cooldown at 6.5%; small late-window insurance
trades keep a flat window above the 8-trade guardrail. Fully
deterministic: decisions are a pure function of the batches received,
with no clock, randomness or network.

Synthetic backtest (`node tools/backtest.ts`, 25 seeded tapes: rising,
falling, chopping, crash-then-recover and flat, with and without a 24-bar
warm-up, next-bar-open fills with fees, slippage and pool impact): bot
+$17,923.47 in total vs buy-and-hold +$8,642.73. Per regime (5 tapes
each): rising +$13,922.44 vs BH +$20,874.24, falling −$130.65 vs BH
−$14,895.58, chopping −$193.83 vs BH +$777.91, crash-recover +$4,636.34
vs BH +$1,656.98, flat −$310.82 vs BH +$229.19. Minimum 10 filled trades
on any tape, worst max drawdown 2.88%, and byte-identical replies across
duplicate runs.

## Run it

```sh
node main.ts
node tools/backtest.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jolly-ibis-10-1107&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
