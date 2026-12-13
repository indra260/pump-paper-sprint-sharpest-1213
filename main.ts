// Sharpest 6h paper sprint bot: "Overhang Staircase".
//
// Thesis: in a six-hour pump.fun replay the money is in the right tail, so
// probe many young curves cheaply once dispersed buying has already lifted
// real reserves past the noise floor, pyramid into the few that keep
// climbing (each add bigger than the last, sized by the harness order cap),
// and let a trailing stop - never a fixed take-profit - decide the exit.
// Bleed is capped by a hard stop, a fast scratch for probes that go nowhere,
// and an instant exit when the creator starts selling into the curve.
//
// Ranked on net PnL after fees with a 10 SOL paper bankroll, at most five
// open positions, buys capped at 1% of a curve's real SOL reserves, and a
// guardrail of twenty round trips of at least 0.01 SOL. Every probe is at
// least 0.012 SOL so each finished probe counts toward that guardrail, and
// probes turn over fast enough to clear twenty distinct mints in six hours
// while the staircase concentrates size on the coins that actually run.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry funnel -------------------------------------------------------
const MIN_REAL_SOL = 1.2; // real reserves must already show real demand
const MAX_REAL_SOL = 14; // above this the cheap part of the curve is gone
const MAX_AGE_SLOTS = 2400; // only young curves (~16 minutes)
const MIN_BUYERS = 10; // dispersed ownership, not one wallet painting
const MAX_TOP_BUYER_SHARE = 0.38; // largest single buyer / gross buys
const MIN_VELOCITY_SOL = 0.6; // real-reserve gain over the lookback window
const VELOCITY_WINDOW = 300; // slots
const RECENT_WINDOW = 150; // slots for the fresh-buy check
const MIN_RECENT_BUY_SOL = 0.7;
const MAX_SELL_SHARE = 0.45; // gross sells / gross buys at entry

// ---- sizing -------------------------------------------------------------
const PROBE_MAX_SOL = 0.05;
const PROBE_MIN_SOL = 0.012;
const ADD_GROWTH = 2.1; // each pyramid add targets this multiple of the last
const ADD_MAX_SOL = 0.85;
const MAX_ADDS = 6;
const ADD_PRICE_STEP = 1.45; // price must rise this much since the last add
const CAP_USE = 0.92; // stay under the 1%-of-real-reserve order cap

// ---- exits --------------------------------------------------------------
const HARD_STOP = 0.7; // sell all at 30% below average entry price
const TRAIL_TIGHT = 0.16; // trailing give-back while the trade is small
const TRAIL_WIDE = 0.3; // trailing give-back once it has doubled
const SCRATCH_SLOTS = 350; // probe that has not worked by now is cut
const SCRATCH_MAX_MULT = 1.06;
const STALE_SLOTS = 2600; // no new peak for this long and barely green: out
const STALE_MAX_MULT = 1.25;
const CREATOR_SELL_SOL = 0.4; // creator dumping this much ends the trade

const SLIPPAGE_BPS = 2500;

interface MintTrack {
  createdSlot: number;
  creator: string;
  buyers: Map<string, number>;
  topBuyerSol: number;
  buySol: number;
  sellSol: number;
  creatorSellSol: number;
  history: { slot: number; realSol: number }[];
  recentBuys: { slot: number; sol: number }[];
  entered: boolean;
  dead: boolean;
}

interface PositionTrack {
  entrySlot: number;
  adds: number;
  lastAddPrice: number;
  lastBuySol: number;
  peakPrice: number;
  peakSlot: number;
  spentSol: number;
  exiting: boolean;
}

const tracks = new Map<string, MintTrack>();
const held = new Map<string, PositionTrack>();
let tripsDone = 0;
const tripMints = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!tracks.has(e.mint)) {
        tracks.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          buyers: new Map(),
          topBuyerSol: 0,
          buySol: 0,
          sellSol: 0,
          creatorSellSol: 0,
          history: [{ slot: e.slot, realSol: 0 }],
          recentBuys: [],
          entered: false,
          dead: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let t = tracks.get(e.mint);
      if (!t) {
        t = {
          createdSlot: e.slot,
          creator: e.creator,
          buyers: new Map(),
          topBuyerSol: 0,
          buySol: 0,
          sellSol: 0,
          creatorSellSol: 0,
          history: [],
          recentBuys: [],
          entered: false,
          dead: false,
        };
        tracks.set(e.mint, t);
      }
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        t.buySol += sol;
        const prev = t.buyers.get(e.user) ?? 0;
        const now = prev + sol;
        t.buyers.set(e.user, now);
        if (now > t.topBuyerSol) t.topBuyerSol = now;
        t.recentBuys.push({ slot: e.slot, sol });
      } else {
        t.sellSol += sol;
        if (e.user === t.creator) t.creatorSellSol += sol;
      }
      const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      const last = t.history[t.history.length - 1];
      if (!last || e.slot - last.slot >= 25) t.history.push({ slot: e.slot, realSol });
      else last.realSol = realSol;
    } else {
      const t = tracks.get(e.mint);
      if (t) t.dead = true;
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'sell' && !f.client_id.startsWith('_')) {
      if (!tripMints.has(f.mint)) {
        tripMints.add(f.mint);
        tripsDone += 1;
      }
    }
  }
}

function velocity(t: MintTrack, slot: number, realSol: number): number {
  let base = realSol;
  for (let i = t.history.length - 1; i >= 0; i--) {
    if (t.history[i].slot <= slot - VELOCITY_WINDOW) {
      base = t.history[i].realSol;
      break;
    }
    base = t.history[i].realSol;
  }
  return realSol - base;
}

function recentBuySol(t: MintTrack, slot: number): number {
  let sum = 0;
  for (let i = t.recentBuys.length - 1; i >= 0; i--) {
    if (t.recentBuys[i].slot < slot - RECENT_WINDOW) break;
    sum += t.recentBuys[i].sol;
  }
  return sum;
}

function entryScore(
  state: BotState,
  mint: string,
  t: MintTrack,
  slot: number,
): number {
  const realSol = realSolOf(state, mint);
  if (t.entered || t.dead) return -1;
  if (slot - t.createdSlot > MAX_AGE_SLOTS) return -1;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return -1;
  if (t.buyers.size < MIN_BUYERS) return -1;
  if (t.buySol <= 0 || t.topBuyerSol / t.buySol > MAX_TOP_BUYER_SHARE) return -1;
  if (t.sellSol / t.buySol > MAX_SELL_SHARE) return -1;
  if (t.creatorSellSol > 0.15) return -1;
  const vel = velocity(t, slot, realSol);
  if (vel < MIN_VELOCITY_SOL) return -1;
  const recent = recentBuySol(t, slot);
  if (recent < MIN_RECENT_BUY_SOL) return -1;
  // Rank by fresh demand per unit of curve already consumed: fast, broad,
  // still-cheap curves first.
  return (vel * Math.sqrt(t.buyers.size) * (1 + recent)) / (1 + realSol);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;

  // Sync held-track bookkeeping with the account: drop positions the
  // harness closed (completion / flatten) or that finished exiting.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!pendingBuy) held.delete(mint);
    }
  }

  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits and pyramid adds on held positions ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    let tr = held.get(mint);
    if (!tr) {
      tr = {
        entrySlot: slot,
        adds: 0,
        lastAddPrice: price,
        lastBuySol: Number(pos.cost_lamports) / SOL,
        peakPrice: price,
        peakSlot: slot,
        spentSol: Number(pos.cost_lamports) / SOL,
        exiting: false,
      };
      held.set(mint, tr);
    }
    if (price > tr.peakPrice) {
      tr.peakPrice = price;
      tr.peakSlot = slot;
    }
    const avgEntry =
      pos.token_amount > 0n
        ? Number(pos.cost_lamports) / Number(pos.token_amount)
        : price;
    const mult = avgEntry > 0 ? price / avgEntry : 1;
    const track = tracks.get(mint);
    const creatorDump =
      track !== undefined && track.creatorSellSol >= CREATOR_SELL_SOL;
    const trail = mult >= 2 ? TRAIL_WIDE : TRAIL_TIGHT;
    const heldSlots = slot - tr.entrySlot;
    const shouldExit =
      !tr.exiting &&
      !pendingMints.has(mint) &&
      (creatorDump ||
        price <= avgEntry * HARD_STOP ||
        price <= tr.peakPrice * (1 - trail) ||
        (heldSlots > SCRATCH_SLOTS && mult < SCRATCH_MAX_MULT) ||
        (slot - tr.peakSlot > STALE_SLOTS && mult < STALE_MAX_MULT));
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      tr.exiting = true;
      freeSol -= txSol;
      continue;
    }
    // Pyramid: only into proven strength, each step materially higher.
    if (
      !tr.exiting &&
      !pendingMints.has(mint) &&
      tr.adds < MAX_ADDS &&
      price >= tr.lastAddPrice * ADD_PRICE_STEP &&
      mult >= 1.15 &&
      orders.length < maxOrders
    ) {
      const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * CAP_USE;
      const want = Math.min(ADD_MAX_SOL, tr.lastBuySol * ADD_GROWTH);
      const size = Math.min(capSol, want);
      if (size >= PROBE_MIN_SOL && freeSol > size + txSol) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        tr.adds += 1;
        tr.lastAddPrice = price;
        tr.lastBuySol = size;
        tr.spentSol += size;
        freeSol -= size + txSol;
      }
    }
  }

  // ---- fresh probes, best funnel score first ----
  let slotsFree =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  // Buys already queued this batch also consume position slots.
  for (const o of orders) if (o.side === 'buy') slotsFree -= 1;
  if (slotsFree > 0 && orders.length < maxOrders) {
    const candidates: { mint: string; score: number }[] = [];
    for (const [mint, t] of tracks) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const score = entryScore(state, mint, t, slot);
      if (score > 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      const capSol = (Number(state.maxBuyLamports(cand.mint)) / SOL) * CAP_USE;
      const size = Math.min(capSol, PROBE_MAX_SOL);
      if (size < PROBE_MIN_SOL) continue;
      if (freeSol <= size + txSol) break;
      const price = priceOf(state, cand.mint);
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      const t = tracks.get(cand.mint);
      if (t) t.entered = true;
      held.set(cand.mint, {
        entrySlot: slot,
        adds: 0,
        lastAddPrice: price,
        lastBuySol: size,
        peakPrice: price,
        peakSlot: slot,
        spentSol: size,
        exiting: false,
      });
      freeSol -= size + txSol;
      slotsFree -= 1;
    }
  }

  // Occasional housekeeping so the track map stays bounded on long windows.
  if (batch.seq % 4000 === 3999) {
    for (const [mint, t] of tracks) {
      if (
        slot - t.createdSlot > 20000 &&
        !state.positions.has(mint) &&
        !pendingMints.has(mint)
      ) {
        tracks.delete(mint);
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
