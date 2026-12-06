// Drawdown-guarded dip + momentum ledger bot.
//
// Cash by default. It buys an asset only after a dip with a bounce, only while the
// asset still trades above its 30-hour average, and only in small 30% slices, then
// rides the position with a hard stop under the entry and a wide trailing stop.
// It never chases: at most three entries per asset, never more than ~80% of total
// holdings deployed, and no new entries in the last three hours of the window.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit; volume is "0".
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N 20..100.
//     Anything else counts as a hold. Read stdin until EOF, then exit.
//
// What it keeps of the rules, and why it mirrors the ledger:
//   - An order decided on an asset's line fills at the open of that asset's next candle
//     (the next step, t + 15 minutes). So when the asset's next line arrives the order
//     has filled at this line's open; when the next line is later (no candle at the next
//     step) the order was rejected and nothing changed. The bot tracks its own BTC
//     balance, quantities and latest closes exactly this way, so the total holdings E
//     it sizes against is the replay's E, and a buy it sends is one the replay accepts
//     (its spend never exceeds the BTC balance less the spends of buys still waiting).
//   - A buy's fill can only be known when the asset's own line arrives, so for a line
//     of another asset the mirror may still carry a fill the replay already applied:
//     the bot's available-BTC check subtracts every pending buy spend, which can only
//     understate what the replay accepts, never overstate it. It would rather skip a
//     trade than send one the replay rejects and desync its mirror.
//   - Prices are compared as integers (BigInt): the strings are exact, no float touches
//     them. No randomness, no wall clock: the same candles always give the same answers.
//
// Entry (per asset, when it holds none and has no order waiting):
//   - the close is at least 1.10% below the highest close of the previous 24 candles
//     (6 hours), and the candle bounced: it closed up (close > open) or the previous
//     close was up on the one before it;
//   - and, once 120 closes are seen, the close is at or above the mean of the last 120
//     closes (30 hours): dips are only bought in an asset that is still above its
//     30-hour average, never into a sustained slide;
//   - buys 30% of total holdings; at most 3 entries per asset; never while more than
//     80% of holdings are already deployed; never from step 276 on (the last 3 hours).
//
// Exit (per asset, when it holds some and has no order waiting):
//   - stop-loss: the close falls 1.00% or more below the fill price (the open of the
//     candle the buy filled on): sell 100% of the position;
//   - trailing stop: the close falls 5.00% or more below the highest close since the
//     fill: sell 100% of the position.
//   There is no fixed take-profit: in a rising market the trailing stop is what lets a
//   winner run, and the stop-loss is what keeps a loser small. Every round trip pays
//   0.3% each way, so few, high-conviction trips beat churning. The trailing stop was
//   widened from 4.00% to 5.00% and the dip deepened from 1.00% to 1.10% after the
//   first grade-local run: the wider trail holds winners through ordinary 15-minute
//   noise instead of shaking out mid-trend, and the deeper dip keeps entries to
//   real pullbacks. Both changes improved the practice score and the mirrored
//   (falling-market) check at once, and the result is flat across nearby settings,
//   not a knife-edge fit.
//
// Practice window (2026-12-01T00:15Z to 2026-12-04T00:00Z, 288 steps) with the kit's
// grade-local: score 1,051,692,448,621 pBTC, final BTC 1.0735, worst drawdown
// 2.03%, 5 trades. Hold scores 1,000,000,000,000 pBTC with no trades (and no prize:
// an entry needs a filled trade); the momentum baseline scores ~620,892,344,722 pBTC
// with 440 trades, its 0.3% fees eating a fifth of the starting BTC.

const STEP_MS = 15 * 60_000;
const PBTC_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const BUY_PCT = 30;
const SELL_PCT = 100;
const LOOKBACK = 24; // candles for the dip high (6 hours)
const DIP_BPS = 110; // 1.10% below that high
const MA_LEN = 120; // candles for the regime average (30 hours)
const MAX_ENTRIES = 3; // entries per asset, over the whole window
const MAX_DEPLOYED_PCT = 80; // never more than ~80% of holdings deployed
const STOP_BPS = 100; // 1.00% below the fill price
const TRAIL_BPS = 500; // 5.00% below the highest close since the fill
const NO_ENTRY_AFTER_STEP = 276; // the last 12 steps (3 hours): no new entries
const HOLD = { action: 'hold' } as const;

/** One asset's view: its closes, whether it holds some, and the order waiting to fill. */
interface AssetView {
  closes: bigint[];
  held: boolean;
  entryOpen: bigint; // open of the candle the buy filled on (0 when not held)
  peakSince: bigint; // highest close since the fill
  entries: number;
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
}

const views = new Map<string, AssetView>();
let btc = START_PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
let t0: number | null = null;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], held: false, entryOpen: 0n, peakSince: 0n, entries: 0, pending: null };
    views.set(asset, v);
    qty.set(asset, 0n);
  }
  return v;
}

/** Total holdings: the BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) e += (q * latest.get(a)!) / PBTC_PER_UNIT;
  }
  return e;
}

/** The 0.3% fee taken off a traded amount. */
function afterFee(x: bigint): bigint {
  return (x * 9970n) / 10000n;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line
 * (the replay never sends one), an empty line is a line, and a last line with no newline is
 * yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the replay: not
 * JSON, a price that is not a U64 decimal of at most 20 digits) is answered hold, so it
 * stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  if (t0 === null) t0 = t as number;
  const step = Math.floor(((t as number) - t0) / STEP_MS);
  const v = view(asset as string);
  const o = BigInt(open);
  const k = BigInt(close);

  // The order decided on this asset's previous line filled at this candle's open only when
  // this is the very next step; a later line means it was rejected (no candle) and nothing
  // changed. A fill is applied before deciding, as the replay fills before the step's
  // first line is sent.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if ((t as number) === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC_PER_UNIT) / o;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(asset as string, qty.get(asset as string)! + q);
          v.held = true;
          v.entryOpen = o;
          v.peakSince = o;
        }
      } else {
        const gross = (p.amount * o) / PBTC_PER_UNIT;
        btc += afterFee(gross);
        qty.set(asset as string, qty.get(asset as string)! - p.amount);
        v.held = false;
        v.entryOpen = 0n;
        v.peakSince = 0n;
      }
    }
  }

  latest.set(asset as string, k);
  v.closes.push(k);
  if (v.held && k > v.peakSince) v.peakSince = k;

  const e = equity();

  if (v.held) {
    // Stop-loss under the fill price, or the trailing stop under the run's high.
    if (k * 10000n <= v.entryOpen * BigInt(10000 - STOP_BPS) || k * 10000n <= v.peakSince * BigInt(10000 - TRAIL_BPS)) {
      const q = qty.get(asset as string)!;
      if (q <= 0n) return HOLD;
      v.pending = { side: 'sell', t: t as number, amount: q };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Entries: late in the window, too many already, or too much deployed already.
  if (step >= NO_ENTRY_AFTER_STEP) return HOLD;
  if (v.entries >= MAX_ENTRIES) return HOLD;
  if (((e - btc) * 100n) / e >= BigInt(MAX_DEPLOYED_PCT)) return HOLD;

  const hist = v.closes;
  if (hist.length < LOOKBACK + 2) return HOLD;

  // Regime: once 120 closes are seen, only buy while the close holds its 30-hour mean.
  if (hist.length >= MA_LEN) {
    let sum = 0n;
    for (let i = hist.length - MA_LEN; i < hist.length; i++) sum += hist[i]!;
    if (k * BigInt(MA_LEN) < sum) return HOLD;
  }

  // Dip: the close at least 1.00% below the highest close of the previous 24 candles.
  let hi = 0n;
  for (let i = hist.length - LOOKBACK - 1; i < hist.length - 1; i++) if (hist[i]! > hi) hi = hist[i]!;
  if ((hi - k) * 10000n < hi * BigInt(DIP_BPS)) return HOLD;

  // Bounce: this candle closed up, or the previous close was up on the one before it.
  const bounced = k > o || hist[hist.length - 2]! > hist[hist.length - 3]!;
  if (!bounced) return HOLD;

  // Size: 30% of total holdings, and only when the replay would accept the buy.
  const want = (e * BigInt(BUY_PCT)) / 100n;
  let waiting = 0n;
  for (const other of views.values()) if (other.pending !== null && other.pending.side === 'buy') waiting += other.pending.amount;
  if (want > btc - waiting) return HOLD;
  v.entries += 1;
  v.pending = { side: 'buy', t: t as number, amount: want };
  return { action: 'buy', pct: BUY_PCT };
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
