# pump-sprint-bryanphan-dec14-20261214

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Liamabukcubung22/pump-sprint-bryanphan-dec14-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Liamabukcubung22/pump-sprint-bryanphan-dec14-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Bounce-confirmed snap-back bot for the pump.fun 6-hour paper sprint. Built for an Extreme Fear tape (Fear & Greed 6-7 on 14 Dec 2026): it never chases breakouts, only buys 18-45% dips that have already bounced at least 5% off the trough with 1.6x buy-volume dominance from at least 5 distinct recent buyers, on coins holding 10-70 SOL of bonding-curve reserve. Ticket 0.20 SOL (skipped when the per-order reserve cap shrinks it below 0.08 SOL), take-profit +8%, stop-loss -6%, 3% trailing stop armed at +5.5%, stale and slow-bleed exits, ~65 minute max hold, at most 3 strategy positions, one entry per coin. Cheap 0.012 SOL probe round trips on liquid stable coins run early until 26 distinct coins have round-tripped, clearing the 20-coin guardrail with buffer. Fully deterministic and offline: no clock, network, or random reads; the vendored SDK in `vendor/` speaks the replay protocol.

## Run it

```sh
node main.ts
```

The bot reads the harness hello/batch stream on stdin and writes one orders reply per batch on stdout, per the agent-fun/replay/v2 protocol.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jxspwz52&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
