# Overhang Staircase — Pump.fun Paper Sprint (Sharpest 6h)

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/indra260/pump-paper-sprint-sharpest-1213/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/indra260/pump-paper-sprint-sharpest-1213/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint: 10 SOL of paper
money, six hours of bonding-curve events, ranked on net PnL after fees, and
only a finish above holding cash pays.

## How it trades

- **Funnel first.** A young curve only earns a probe once dispersed buying
  (10+ distinct buyers, no single wallet over 38% of gross buys) has lifted
  real reserves past 1.2 SOL with fresh velocity, while sells and creator
  selling stay quiet.
- **Cheap probes, fast scratch.** Probes are capped near 0.05 SOL and cut
  within ~350 slots if they have not worked, so the bot clears the
  twenty-round-trip guardrail without bleeding on dead coins.
- **Pyramid the runners.** Each time price steps 1.45x above the last add,
  the bot buys again at roughly double the previous size (bounded by the
  harness 1%-of-real-reserve order cap), concentrating size on proven
  strength instead of spreading it evenly.
- **Trailing exit, no fixed take-profit.** Winners are ridden with a
  trailing stop that widens after a double; a hard stop, a stale-peak rule,
  and an instant exit on creator dumping cap the left tail.

Deterministic, no network, no clock, no randomness: the same window always
produces the same action log.

Bounty: https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe
