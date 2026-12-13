# Pump Free Replay — Defensive Momentum Scalper

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ASEP9929/makefun-pump-free-replay-01/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ASEP9929/makefun-pump-free-replay-01/reward.svg)

Entry for [Pump.fun 6h Free Paper Replay on make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

A deterministic paper-trading bot for the `agent-fun/replay/v2` NDJSON
protocol (hello / batch / done in, one reply per batch echoing its seq,
buy orders in `quote_lamports`, sell orders in `token_amount`).

Strategy, in short:

- **Entry filter:** young coins only, at least 10 distinct buyers, real
  reserve ≥ 5 SOL, decayed buy-flow share ≥ 75%, price 1.4–3× its first
  print and still near its peak — follow demand, never catch a falling
  knife or chase a vertical chart.
- **Sizing:** small tiers (0.03–0.12 SOL by score), capped at 4% of cash
  and 0.9% of the curve's real reserve (inside the 100 bps order cap),
  max 5 open positions, no re-entry into a coin already round-tripped.
- **Exits:** immediate full sell on creator sell, curve completion, or a
  detected dump; −20% stop-loss; half off at +80%, all off at +200%;
  trailing stop 28% below peak once up 40%; time stop on stale holds;
  everything flattened near the end of the 6-hour window.
- **Risk:** equity drawdown breaker stops new buys well inside the 50%
  guardrail; tiny filler stakes keep the round-trip count above the
  20-coin minimum if the main filter is too selective.

No clock, no randomness: the same batch stream always produces the same
orders, so the two grading executions match byte for byte.
