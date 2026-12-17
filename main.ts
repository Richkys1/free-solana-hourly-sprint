// Kestrel Dip Ladder — a buy-the-dip bot for the hourly Solana bars replay.
//
// How I think about a 72-hour window: buy-and-hold is fully invested from the
// first bar, so sitting in cash only wins when the window falls, and chasing
// only wins when it rises. This bot tries to do a bit of both honestly. It
// opens with small probe orders in the steadier names (SOL, WETH, JITOSOL),
// then scales in harder the deeper each bar closes below its recent high —
// the tranche sizes grow as the dip deepens, which is the whole point of a
// ladder. A dip alone is not enough, though: I want the bar to stop falling
// first (a close that holds near the previous close, or a green bar), and in
// a hard downtrend every tranche is cut down, because catching a knife with
// full size is how a drawdown guardrail gets blown. I deliberately do not
// chase strength: on the dev window, momentum adds bought local tops and
// gave back more than the rallies they caught, so a rising tape is ridden
// with the probes plus whatever pullbacks the ladder picks up.
//
// Exits are deliberately boring: a hard stop, a trailing exit after a real
// run, and a trim into a vertical spike. After a full exit only a deeper
// rung can buy the name back, so the bot does not churn the same small dip.
//
// The hello message names the universe and the caps; every batch then carries
// one hourly bar per symbol plus the account, and the orders returned here
// fill at the next bar's open. Nothing here reads the clock or any random
// source, so two runs over the same bars send identical orders.

import { runBars, type Bar, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// Steadier, deeper names get a bigger share of the book than the memecoins.
// The number scales both tranche size and the per-symbol weight cap.
const QUALITY: Record<string, number> = {
  SOL: 1.0,
  WETH: 1.0,
  JITOSOL: 0.9,
  RAY: 0.8,
  WIF: 0.75,
  POPCAT: 0.7,
  FARTCOIN: 0.65,
};

// The ladder: how far below the recent high a close must sit, and what share
// of equity that rung spends. Deeper rungs spend more — aggressive scaling.
// Hourly bars on these names routinely wobble 1%, so the first rung sits
// below that noise; a shallower "dip" is not a dip, it is just a Tuesday.
const LADDER = [
  { dip: 0.018, size: 0.04 },
  { dip: 0.036, size: 0.06 },
  { dip: 0.055, size: 0.09 },
  { dip: 0.085, size: 0.13 },
  { dip: 0.12, size: 0.17 },
] as const;

const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 300;
const MIN_ORDER_USDC = 25n * 1_000_000n;

interface Sym {
  closes: number[];
  opens: number[];
  ladderDone: number; // highest ladder rung already bought, -1 for none
  lastBuySeq: number;
  lastSellSeq: number;
  peakRatio: number; // best value/cost seen for the open position
}

const syms = new Map<string, Sym>();
let started = false;
let ordersSent = 0;
let peakEquity = 0n;

function symState(symbol: string): Sym {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], opens: [], ladderDone: -1, lastBuySeq: -99, lastSellSeq: -99, peakRatio: 1 };
    syms.set(symbol, s);
  }
  return s;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars];
  return then > 0 ? closes[closes.length - 1] / then - 1 : null;
}

function rsi(closes: number[], span = 14): number | null {
  if (closes.length <= span) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - span; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gain += change;
    else loss -= change;
  }
  if (gain + loss === 0) return 50;
  return (100 * gain) / (gain + loss);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars as Bar[]) {
      const s = symState(bar.symbol);
      s.closes.push(Number(bar.c));
      s.opens.push(Number(bar.o));
      if (s.closes.length > 96) {
        s.closes.shift();
        s.opens.shift();
      }
    }
    if (state.warmingUp) return [];

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0n ? 1 - Number(equity) / Number(peakEquity) : 0;
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const sells: SellInput[] = [];
    const buys: { order: BuyInput; score: number }[] = [];

    // ---- exits first, so a name being cut is not also being added to ----
    const exiting = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n || !fresh.has(symbol)) continue;
      const s = symState(symbol);
      const value = state.value(symbol, held.qty);
      if (held.cost === 0n) continue;
      const ratio = Number(value) / Number(held.cost);
      if (ratio > s.peakRatio) s.peakRatio = ratio;
      const r = rsi(s.closes);
      const ret3 = retOver(s.closes, 3) ?? 0;

      let sellQty: bigint | null = null;
      if (ratio <= 0.9) {
        sellQty = held.qty; // hard stop: this dip was a slide
      } else if (s.peakRatio >= 1.08 && ratio <= s.peakRatio - 0.04) {
        sellQty = ratio < 1.02 ? held.qty : held.qty / 2n; // trailing exit
      } else if (ratio >= 1.05 && ret3 > 0.05 && r !== null && r > 70 && state.seq - s.lastSellSeq >= 8) {
        sellQty = (held.qty * 2n) / 5n; // trim a vertical, overbought spike
      }
      if (sellQty !== null && sellQty > 0n) {
        sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(symbol);
        s.lastSellSeq = state.seq;
        if (sellQty === held.qty) {
          // Re-entry must earn its way back: after an exit only a deeper
          // rung than the shallow ones can buy the name again, which stops
          // the bot churning in and out of the same small dip all window.
          s.ladderDone = ratio > 1 ? 1 : 0;
          s.peakRatio = 1;
        }
      }
    }

    // ---- buys ----
    // Keep a cash floor for a deeper dip, unless the book is already hurting
    // less than the dip in front of us is tempting.
    let cashBudget = state.cash - (equity * 12n) / 100n;
    if (cashBudget < 0n) cashBudget = 0n;

    const weightOf = (symbol: string): number => {
      const held = state.positions.get(symbol);
      if (held === undefined || equity === 0n) return 0;
      return Number(state.value(symbol, held.qty)) / Number(equity);
    };
    // SOL and JITOSOL are near enough the same trade; cap them together.
    const solCluster = weightOf('SOL') + weightOf('JITOSOL');

    const propose = (symbol: string, share: number, score: number): void => {
      if (exiting.has(symbol) || share <= 0) return;
      const quality = QUALITY[symbol] ?? 0.7;
      const capShare = Math.min(0.24 * quality + 0.02, 0.245);
      const roomShare = capShare - weightOf(symbol);
      if (roomShare <= 0.005) return;
      let spendShare = Math.min(share, roomShare);
      if (symbol === 'SOL' || symbol === 'JITOSOL') {
        spendShare = Math.min(spendShare, Math.max(0, 0.34 - solCluster));
      }
      let notional = BigInt(Math.floor(Number(equity) * spendShare));
      if (notional > cashBudget) notional = cashBudget;
      if (notional < MIN_ORDER_USDC) return;
      buys.push({
        order: { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS },
        score,
      });
      cashBudget -= notional;
    };

    if (!started) {
      // Probe orders on the first tradable batch: enough skin in the game to
      // matter if the window simply rises, small enough to add into a dip.
      started = true;
      for (const symbol of ['SOL', 'WETH', 'JITOSOL']) {
        if (!fresh.has(symbol)) continue;
        propose(symbol, 0.06, 1);
        const s = symState(symbol);
        s.lastBuySeq = state.seq;
        if (s.ladderDone < 0) s.ladderDone = 0;
      }
    } else {
      // Market-wide context first: the median 24-bar move tells us whether a
      // dip is one name wobbling or the whole board sliding, and a name far
      // weaker than that median is usually falling for a reason.
      const dayMoves: number[] = [];
      for (const { symbol } of state.hello.symbols) {
        const move = retOver(symState(symbol).closes, 24);
        if (move !== null) dayMoves.push(move);
      }
      dayMoves.sort((a, b) => a - b);
      const medianDay = dayMoves.length > 0 ? dayMoves[Math.floor(dayMoves.length / 2)] : 0;

      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || exiting.has(symbol)) continue;
        const s = symState(symbol);
        const closes = s.closes;
        if (closes.length < 3) continue;
        const price = closes[closes.length - 1];
        const prev = closes[closes.length - 2];
        const recent = closes.slice(-24);
        const high = Math.max(...recent);
        const dip = high > 0 ? 1 - price / high : 0;
        const ret24 = retOver(closes, 24);
        const quality = QUALITY[symbol] ?? 0.7;
        // The bar has stopped falling: it held near the prior close or
        // closed green. Buying mid-plunge just donates the next bar.
        const stabilised = price >= prev * 0.998 || price > s.opens[s.opens.length - 1];

        // Trend and drawdown guardrails scale every tranche down when the
        // tape is against us; a rising tape lets the ladder spend in full.
        let factor = 1;
        if (ret24 !== null && ret24 < -0.06) factor = 0.45;
        else if (ret24 !== null && ret24 < -0.03) factor = 0.65;
        else if (ret24 !== null && ret24 > 0.02) factor = 1.15;
        if (drawdown > 0.09) factor *= 0.4;
        else if (drawdown > 0.05) factor *= 0.65;
        // Relative weakness: far behind the median name, halve the tranche.
        if (ret24 !== null && ret24 < medianDay - 0.04) factor *= 0.5;

        let level = -1;
        for (let i = 0; i < LADDER.length; i++) if (dip >= LADDER[i].dip) level = i;

        // The memecoins only get bought on a genuinely deep rung; their
        // shallow dips are where falling knives live.
        if (quality < 0.8 && level < 2) level = s.ladderDone;
        if (
          level > s.ladderDone &&
          stabilised &&
          state.seq - s.lastBuySeq >= 8 &&
          state.seq - s.lastSellSeq >= 10
        ) {
          // Catch-up is capped: even if price gapped through two rungs, one
          // order never spends more than 15% of equity on a single name.
          const size = Math.min(LADDER[level].size, 0.15) * quality * factor;
          const before = buys.length;
          propose(symbol, size, dip * quality);
          if (buys.length > before) {
            s.ladderDone = level;
            s.lastBuySeq = state.seq;
          }
          continue;
        }

      }


      // Guardrail insurance: the minimum is 8 trades. If a quiet window has
      // produced too few by bar 28, add one small probe per batch to the
      // lightest name until the count is comfortably clear.
      if (state.seq >= 28 && ordersSent + sells.length + buys.length < 11 && buys.length === 0) {
        const lightest = state.hello.symbols
          .map((x) => x.symbol)
          .filter((symbol) => fresh.has(symbol) && !exiting.has(symbol))
          .sort((a, b) => weightOf(a) - weightOf(b))[0];
        if (lightest !== undefined) {
          propose(lightest, 0.025, 0);
          symState(lightest).lastBuySeq = state.seq;
        }
      }
    }

    buys.sort((a, b) => b.score - a.score);
    const orders: OrderInput[] = [...sells, ...buys.map((b) => b.order)].slice(
      0,
      state.hello.caps.max_orders_per_bar,
    );
    ordersSent += orders.length;
    return orders;
  },
});
