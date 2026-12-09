# Pump.fun 6h Paper Sprint — momentum rider v2

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ifulchina-ops/pump6h-rotatedwave-v2/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ifulchina-ops/pump6h-rotatedwave-v2/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Bounty: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e

## What the bot does

The bot watches fresh Pump.fun bonding curves during the six-hour replay and
only steps in when a young curve already shows broad, sustained demand: many
distinct buyers, net SOL inflow that is still accelerating in the second half
of a short tape window, and enough real SOL in the curve to suggest the move
has legs. Entries start small and grow in steps while price and fresh inflow
keep confirming the trend, capped per coin and across the whole book.

Exits are layered. A hard stop cuts losers early, a trailing stop protects
gains once a position has moved in our favor, and a partial take-profit banks
part of a big winner. Curves that gather substantial real SOL switch to a
slower "riding" exit so durable runners are not shaken out by normal noise.
If the coin's creator sells while we hold, or a position goes stale without
progress, the bot leaves. Tiny pacing probes keep the run's activity counts
on schedule without meaningfully risking capital.

Everything is deterministic: decisions depend only on the replayed tape, the
curve reserves, and the account state, never on wall-clock time or chance.
