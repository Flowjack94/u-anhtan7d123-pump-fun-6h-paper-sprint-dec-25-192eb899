// Near-graduation flow rider for the pumpfun-replay/v2 paper benchmark.
// Buys coins showing fresh, broad buy flow with real reserves already in the
// graduation zone, then exits on take-profit, stop-loss, trailing stop, or
// time. Deterministic: no clock, no randomness, bigint reserve math only.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

const SIZE = LAMPORTS_PER_SOL / 3n; // ~0.33 SOL per entry
const MAX_OPEN = 14;
const MIN_REAL = 18n * LAMPORTS_PER_SOL;
const MAX_REAL = 120n * LAMPORTS_PER_SOL;
const MIN_BUYS = 18;
const MIN_BUY_VOL = 10n * LAMPORTS_PER_SOL;
const MIN_BUYERS = 10;
const FRESH_SLOTS = 400;
const TIME_EXIT_SLOTS = 1800;
const TP_BPS = 2000n; // +20%
const SL_BPS = -800n; // -8%
const TRAIL_ARM_BPS = 1000n; // arm trailing at +10%
const TRAIL_GAP_BPS = 700n; // exit 7% below peak once armed

interface Stats {
  buys: number;
  buyVol: bigint;
  sellVol: bigint;
  buyers: Set<string>;
  creatorSold: boolean;
  firstPrice: bigint; // scaled: virtual_quote * 1e12 / virtual_token
  lastBuySlot: number;
}
interface Held {
  entrySlot: number;
  peakBps: bigint;
  selling: boolean;
}

const stats = new Map<string, Stats>();
const held = new Map<string, Held>();
const traded = new Set<string>();
let fillerCount = 0;

function price(vq: bigint, vt: bigint): bigint {
  return vt === 0n ? 0n : (vq * 1_000_000_000_000n) / vt;
}
function bpsChange(now: bigint, base: bigint): bigint {
  return base === 0n ? 0n : ((now - base) * 10_000n) / base;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    // Fold this batch's trades into per-coin flow stats.
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let s = stats.get(ev.mint);
      if (!s) {
        s = {
          buys: 0, buyVol: 0n, sellVol: 0n, buyers: new Set(),
          creatorSold: false,
          firstPrice: price(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
          lastBuySlot: -1,
        };
        stats.set(ev.mint, s);
      }
      const amt = BigInt(ev.quote_amount);
      if (ev.is_buy) {
        s.buys++;
        s.buyVol += amt;
        s.buyers.add(ev.user);
        s.lastBuySlot = ev.slot;
      } else {
        s.sellVol += amt;
        if (ev.user === ev.creator) s.creatorSold = true;
      }
    }
    // Exits first.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || !h || h.selling || curve.complete) continue;
      const now = price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Entry price implied by cost: compare current value vs cost instead.
      const value = (pos.token_amount * curve.virtual_quote_reserves) /
        (curve.virtual_token_reserves + pos.token_amount);
      const pnlBps = bpsChange(value, pos.cost_lamports);
      if (pnlBps > h.peakBps) h.peakBps = pnlBps;
      const aged = batch.slot - h.entrySlot >= TIME_EXIT_SLOTS;
      const trailHit = h.peakBps >= TRAIL_ARM_BPS && pnlBps <= h.peakBps - TRAIL_GAP_BPS;
      if (pnlBps >= TP_BPS || pnlBps <= SL_BPS || trailHit || aged) {
        h.selling = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
      }
    }
    // Entries: fresh broad flow near graduation, never re-enter a coin.
    let open = state.positions.size + state.pending.size;
    if (open < MAX_OPEN) {
      for (const [mint, s] of stats) {
        if (open >= MAX_OPEN || orders.length >= 20) break;
        if (traded.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves > MAX_REAL) continue;
        if (s.creatorSold) continue;
        if (batch.slot - s.lastBuySlot > FRESH_SLOTS) continue;
        const now = price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const up = bpsChange(now, s.firstPrice);
        if (up > 50_000n) continue;
        const strict = curve.real_quote_reserves >= MIN_REAL && s.buys >= MIN_BUYS &&
          s.buyVol >= MIN_BUY_VOL && s.buyers.size >= MIN_BUYERS &&
          s.sellVol * 5n < s.buyVol * 2n && up >= 3000n;
        const filler = curve.real_quote_reserves >= 10n * LAMPORTS_PER_SOL && s.buys >= 12 &&
          s.buyVol >= 6n * LAMPORTS_PER_SOL && s.buyers.size >= 7 &&
          s.sellVol * 5n < s.buyVol * 3n && up >= 2000n;
        if (!strict && (!filler || fillerCount >= 22)) continue;
        if (!strict) fillerCount++;
        const size = strict ? SIZE : LAMPORTS_PER_SOL / 20n;
        if (state.cash < size * 2n) break;
        traded.add(mint);
        held.set(mint, { entrySlot: batch.slot, peakBps: 0n, selling: false });
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 1200 });
        open++;
      }
    }
    return orders;
  },
});
