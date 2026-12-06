# Strategy — Drawdown-guarded dip + momentum ledger bot

## The game

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY against BTC
on 15-minute candles. Each trade pays a 0.3% fee and must be at least 20% of total
holdings. Score = final BTC x (1 - worst drawdown). An entry with no filled trade
ranks below every entry that traded and takes no prize, however high its score.

## Idea

Cash by default, few high-conviction trips, survival first. The winners of the
last final similar competitions were patient: cash by default, dip or
mean-reversion entries with momentum confirmation, strict stops and exits, small
sizing, few trips. Overtrading loses to the 0.3% fee and to drawdown: the momentum
baseline makes 440 trades on the practice window and its fees eat a fifth of the
starting BTC. This bot is built the other way: it usually holds cash and only
buys a confirmed dip, then rides it with a wide trailing stop.

## Entry (per asset, when it holds none)

- The close is at least **1.10% below the highest close of the previous 24
  candles** (6 hours), and the candle bounced: it closed up (close > open), or
  the previous close was up on the one before it.
- And, once 120 closes are seen, the close is at or above the **mean of the last
  120 closes** (30 hours): dips are only bought while the asset still trades
  above its 30-hour average, never into a sustained slide.
- Buys **30% of total holdings**. At most **3 entries per asset** over the whole
  window, never while more than **~80% of holdings** are already deployed, and
  never from step 276 on (the last 3 hours of the window).

## Exit (per asset, when it holds some)

- **Stop-loss:** the close falls 1.00% or more below the fill price (the open of
  the candle the buy filled on): sell 100% of the position.
- **Trailing stop:** the close falls 5.00% or more below the highest close since
  the fill: sell 100% of the position.
- There is **no fixed take-profit**: in a rising market the trailing stop is
  what lets a winner run, and the stop-loss is what keeps a loser small. The
  trailing stop was widened from 4.00% to 5.00% and the dip deepened from 1.00%
  to 1.10% after the first grade-local run: the wider trail holds winners
  through ordinary 15-minute noise instead of shaking out mid-trend, and the
  deeper dip keeps entries to real pullbacks. Both changes improved the
  practice score and the mirrored (falling-market) check at once.

## Bookkeeping

An order fills at the open of the asset's next candle, so the bot tracks its own
BTC balance, quantities and latest closes and only counts an order as filled
when the asset's next line arrives (a later line means the order was rejected).
It sizes buys against the total holdings E that the replay itself uses, and only
sends a buy whose spend fits the BTC balance less the spends of buys still
waiting, so a sent buy is one the replay accepts. All prices are compared as
BigInt (exact integer strings, no floats). No randomness, no wall clock: the
same candles always give the same answers.

## Practice result

Practice window 2026-12-01T00:15Z to 2026-12-04T00:00Z (288 steps), kit
`grade-local`: score 1,051,692,448,621 pBTC, final BTC 1.0735, worst drawdown
2.03%, 5 trades. Hold scores 1.000 BTC with 0 trades (no prize: an entry needs a
filled trade); the momentum baseline scores ~0.621 BTC with 440 trades.

## Robustness

The rules were checked on a mirrored (falling) practice window and on
return-shuffled windows: the bot keeps a shallow drawdown and a score near or
above 1.0 in the falling case (~0.97) and above 1.0 in most shuffled cases. The
parameters were swept around the chosen values and the result is flat across
nearby settings, not a knife-edge fit to one window.
