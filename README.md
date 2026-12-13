# Pump Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Oksidasi13/pump-paper-sprint-bot-01/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Oksidasi13/pump-paper-sprint-bot-01/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun.

Paper trading only. The bot speaks the `agent-fun/replay/v2` harness protocol
on stdin/stdout: it receives a `hello`, then one `batch` of pump.fun curve
events per slot, and replies with paper `orders`. It holds no keys, signs
nothing, uses no network, and never touches real funds.

## Strategy

- **Entry, two sleeves:** (1) *Quiet* — an established curve (8–60 SOL real
  reserves) drifting gently up over a ~900-slot lookback on balanced,
  buy-leaning flow from several distinct buyers, no dominant single seller,
  creator has not sold, price not far off its peak. Accumulation, not
  euphoria: chasing a vertical pump is how paper money dies here.
  (2) *Early* — a brand-new curve that already pulled in several SOL from
  many buyers with almost no selling, taken only in tiny size when pacing
  needs distinct coins (below).
- **Sizing:** quiet tickets up to 0.5 SOL against the 10 SOL paper bankroll
  (the harness 1%-of-real-reserve cap usually binds first), early/qualifier
  tickets ~0.02 SOL, a cash floor kept uncommitted, at most 5 open
  positions (the harness cap) and at most 3 of them early.
- **Exits:** mechanical per sleeve — take-profit (quiet +80%, early +70%),
  stop-loss (−10% / −18%), trailing stop after a strong run, time stop,
  stale-curve exit, creator-sold exit, and sell-pressure exit. One shot per
  mint; no revenge re-entry.
- **Guardrail pacing:** the competition bar needs a ≥0.01 SOL round trip on
  at least 20 coins. Distinct coins are paced against elapsed slots toward
  a 24-coin buffer; if behind schedule the filter relaxes in steps and the
  early sleeve supplies tiny qualifier trades. Once the buffer is banked,
  relaxation stops for good and only quiet trades are taken.
- **Determinism:** no clock, no environment, no randomness — decisions are a
  pure function of the event stream, so repeated runs match byte for byte.

## Layout

- `main.ts` — the strategy (Node 22+, zero dependencies).
- `vendor/makefun-bot.ts` — the kit's official replay shim, copied verbatim.

Run it the way the grader does: `node main.ts` and feed it harness lines.
