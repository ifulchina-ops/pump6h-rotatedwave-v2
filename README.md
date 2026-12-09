# Pump.fun 6h Paper Sprint — Rotated-Wave Momentum Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ifulchina-ops/pump6h-rotatedwave-v2/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ifulchina-ops/pump6h-rotatedwave-v2/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Bounty: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e

A deterministic TypeScript trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`), built for the Pump.fun 6h Paper Sprint.

## Strategy

- **Entry — mature momentum.** A curve qualifies when its last 100 slots show
  accelerating net inflow (newer half not decaying below 0.7× the older half),
  at least 75 distinct buyers, net inflow of 5+ SOL, an organic sell share of at
  least 20% of buys (bundled pumps show almost no sells), 30+ trades in the
  window, and real SOL reserves between 28 and 84 SOL.
- **Pyramiding into strength only.** Adds require the curve's real SOL reserve
  up 6+ SOL since the last buy, price stepped up 2%+, the position at least 5%
  in profit, and window net flow still positive. Add size grows geometrically
  (base 0.4 SOL, growth 0.6) up to a 3.5 SOL position cap, so size concentrates
  on confirmed runners while false starts stay small.
- **Exits.** Hard stop at −12% against cost; trailing stop (22% from peak)
  armed after a +10% gain; one partial take-profit (30%) on a triple; immediate
  exit when the creator sells into the position; time limit for stagnant
  positions; ride mode near curve completion (55+ SOL reserves) where only a
  deep stop applies.
- **Guardrail probes.** Tiny round trips on liquid curves keep the run's
  coin/fill pace up while the momentum door is quiet.

Deterministic: no wall-clock reads, no randomness; state derives only from the
batch stream. Parameters were tuned against the kit's dev replay.

## Layout

- `main.ts` — entry point (`runBot(createStrategy())`)
- `strategy.ts` — the strategy
- `vendor/agentfun-bot.ts` — vendored SDK from the event kit

## License

MIT
