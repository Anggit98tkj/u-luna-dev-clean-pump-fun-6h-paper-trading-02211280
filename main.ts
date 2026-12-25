// Liquidity-Filtered Sniper: a disciplined early buyer for the pump.fun paper replay.
//
// What the dev window taught this bot (128k events, ~1.2k coins): coins live fast. The ones
// that complete do it in minutes, most others spike once and bleed out, and buying the dip
// after a collapse mostly buys a death spiral. Chasing a coin that is already extended is
// just as bad once ~1.25% curve fees per side are counted. The edge, such as it is, sits in
// between: wait until a coin has proven real demand, buy before it is extended, and leave
// quickly in both directions.
//
// Entry checklist (all must hold, evaluated on the coin's own trades):
//   * proven demand, not yet late: real SOL reserve between 9 and 25 SOL (below 9 the
//     1%-of-reserve size cap is too small to matter; above 25 the easy move is usually gone),
//     >= 22 distinct buyers, >= 20 trades, age 20 seconds to 30 minutes
//   * not broken, not vertical: spot price no more than 10% below its peak, and no more
//     than +60% in the last minute, because a fill two slots later on a vertical coin pays
//     a far worse price than the one that triggered the decision
//   * one entry per coin, at most 5 open positions, stake = min(size cap, 0.2 SOL),
//     slippage guard 15% so a fill that gapped away in the 2-slot latency is refused
//
// Exits (estimated liquidation value vs cost, constant-product impact and fees included):
//   * take profit at +25%; trailing stop 22% below the best value once +18% was seen, so a
//     runner is given room but its gains are not handed back
//   * hard stop at -12%: in this market a coin that falls that far after proving demand
//     rarely recovers, and a tight stop keeps the slot free for the next candidate
//   * reserve-collapse stop under 1.5 SOL, creator-sell stop (only sells after our entry)
//   * time stop: 20 minutes without +10%, 60 minutes absolute; flatten near the window end
//
// Guardrail insurance: the ranking bar needs round trips on >= 20 coins. If late in the
// 6-hour window fewer than 20 coins have been bought, the demand thresholds relax in two
// steps so breadth is reached with small stakes instead of missing the bar entirely. Time
// is measured in 6-hour blocks from the first event, so a longer dev replay keeps trading
// instead of stopping after the first block.
//
// Deterministic: no clock, no randomness, no environment reads. Time comes only from event
// timestamps inside the replay. Paper money only; no coin is ever hardcoded.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL); // 1e9 lamports; floats are fine for ratios
const WINDOW_SEC = 6 * 3600;

interface Track {
  firstTs: number;
  lastTs: number;
  trades: number;
  buyers: Set<string>;
  creator: string | null;
  creatorSoldAfterEntry: boolean;
  peakPrice: number; // virtual quote per virtual token
  peakReserve: number; // lamports
  phist: { ts: number; p: number }[]; // spot price, last minute
  bought: boolean;
  entryTs: number; // 0 until a position is first seen
  peakValueRatio: number;
}

const tracks = new Map<string, Track>();
let startTs = 0; // first event timestamp seen: the window clock
let lastTs = 0;
let distinctBought = 0;
let batches = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function track(mint: string, ts: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      firstTs: ts, lastTs: ts, trades: 0, buyers: new Set(), creator: null,
      creatorSoldAfterEntry: false, peakPrice: 0, peakReserve: 0, phist: [],
      bought: false, entryTs: 0, peakValueRatio: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

/** Estimated SOL received for selling `tokens` now: constant product, less ~1.25% fees. */
function estSellValue(vq: bigint, vt: bigint, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || vt === 0n) return 0;
  return (Number(vq) * t) / (Number(vt) + t) * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    batches += 1;
    const orders: OrderInput[] = [];
    const touched: string[] = [];
    const touchedSet = new Set<string>();

    for (const e of batch.events) {
      const ts = e.event === 'CompleteEvent' ? lastTs : Number(e.timestamp);
      if (ts > 0) {
        if (startTs === 0) startTs = ts;
        if (ts > lastTs) lastTs = ts;
      }
      if (!touchedSet.has(e.mint)) { touchedSet.add(e.mint); touched.push(e.mint); }
      if (e.event === 'CreateEvent') {
        const t = track(e.mint, ts || lastTs);
        t.creator = e.creator;
        t.firstTs = ts || lastTs;
      } else if (e.event === 'TradeEvent') {
        const t = track(e.mint, ts || lastTs);
        t.lastTs = ts || lastTs;
        t.trades += 1;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const reserve = Number(BigInt(e.real_quote_reserves));
        if (reserve > t.peakReserve) t.peakReserve = reserve;
        if (p > t.peakPrice) t.peakPrice = p;
        if (p > 0) {
          t.phist.push({ ts: t.lastTs, p });
          while (t.phist.length > 0 && t.lastTs - t.phist[0].ts > 60) t.phist.shift();
        }
        if (e.is_buy) {
          if (t.buyers.size < 300) t.buyers.add(e.user);
        } else if (t.bought && t.creator !== null && e.user === t.creator) {
          t.creatorSoldAfterEntry = true;
        }
      }
    }

    const elapsed = startTs === 0 ? 0 : lastTs - startTs;
    const blockElapsed = elapsed % WINDOW_SEC;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // ---- exits first: free the slots before considering new entries
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || pendingMints.has(mint) || curve.complete) continue;
      if (t !== undefined && t.entryTs === 0) t.entryTs = lastTs;
      const value = estSellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const ratio = pos.cost_lamports === 0n ? 1 : value / Number(pos.cost_lamports);
      if (t !== undefined && ratio > t.peakValueRatio) t.peakValueRatio = ratio;
      const heldSec = t === undefined ? 0 : lastTs - t.entryTs;
      const reserve = Number(curve.real_quote_reserves);
      let sell = false;
      if (ratio >= 1.25) sell = true; // take profit
      else if (t !== undefined && t.peakValueRatio >= 1.18 && ratio <= t.peakValueRatio * 0.78) sell = true; // trail
      else if (ratio <= 0.88) sell = true; // hard stop
      else if (reserve < 1.5 * SOL) sell = true; // liquidity gone
      else if (t !== undefined && t.creatorSoldAfterEntry) sell = true;
      else if (heldSec > 3600) sell = true; // absolute time stop
      else if (heldSec > 1200 && ratio < 1.1) sell = true; // stale position
      else if (blockElapsed > WINDOW_SEC - 900) sell = true; // flatten into the close ourselves
      if (sell && orders.length < state.hello.caps.max_orders_per_batch && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
        free -= tx;
        pendingMints.add(mint);
      }
    }

    // ---- entries: first-come among coins passing the checklist, in event order
    if (blockElapsed < WINDOW_SEC - 1800 && slots > 0) {
      // Relaxation ladder for the 20-coin breadth bar, only when behind schedule.
      const behind = distinctBought < 20;
      const late = blockElapsed > WINDOW_SEC * 0.62;
      const veryLate = blockElapsed > WINDOW_SEC * 0.8;
      const minReserve = behind && veryLate ? 4 * SOL : behind && late ? 6 * SOL : 9 * SOL;
      const minBuyers = behind && veryLate ? 10 : behind && late ? 15 : 22;
      const minTrades = behind && veryLate ? 12 : behind && late ? 16 : 20;
      const maxDip = behind && veryLate ? 0.35 : behind && late ? 0.2 : 0.1;
      const maxReserve = behind && veryLate ? 60 * SOL : behind && late ? 40 * SOL : 25 * SOL;
      const maxVel = behind && veryLate ? 2.0 : behind && late ? 1.2 : 0.6;

      for (const mint of touched) {
        if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const t = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined || curve.complete) continue;
        if (t.bought || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const age = lastTs - t.firstTs;
        if (age < 20 || age > 1800) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve < minReserve || reserve > maxReserve) continue;
        if (t.buyers.size < minBuyers || t.trades < minTrades) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p <= 0 || t.peakPrice <= 0) continue;
        if (1 - p / t.peakPrice > maxDip) continue; // collapsed already: skip the spiral
        const old = t.phist[0];
        if (old !== undefined && old.p > 0 && p / old.p - 1 > maxVel) continue; // too vertical to fill well
        const cap = state.maxBuyLamports(mint);
        const stakeCap = BigInt(Math.floor(0.2 * SOL));
        const stake = cap < stakeCap ? cap : stakeCap;
        if (stake < BigInt(Math.floor(0.04 * SOL))) continue; // too small to matter after fees
        if (free < stake + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 1500 });
        free -= stake + tx;
        slots -= 1;
        t.bought = true;
        distinctBought += 1;
      }
    }

    // ---- prune dead tracks so a long firehose cannot grow memory without bound
    if (batches % 2000 === 0) {
      for (const [mint, t] of tracks) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete || (lastTs - t.lastTs > 5400 && t.peakReserve < 6 * SOL)) tracks.delete(mint);
      }
    }

    return orders;
  },
});
