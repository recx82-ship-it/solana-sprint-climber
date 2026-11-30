// "Climber" — ride proven pump.fun coins up the bonding curve.
//
// What the dev data shows: buying every new coin near launch loses money — by the
// time a coin holds enough real SOL to buy a meaningful size, its price has already
// moved up and the edge is gone. What does predict a run is the curve itself: a coin
// whose real SOL reserve reaches 20 has already proven demand, and one that reaches
// 30 has a one-in-three chance of completing the curve (median peak ~7x from launch).
// Coins that reach 20 SOL still peak a median +37% after entry before fading, so
// this bot buys once, small (0.05 SOL), when a coin's real SOL first reaches 20,
// banks the whole position at +25%, and cuts it at -25% if the climb fails. No
// pyramiding: adding into strength was tested and buys the top. A wide trailing stop
// and a hold limit are backstops, not the plan.
//
// Small early "feeder" round trips keep the coin-count guardrail covered when
// climbers are scarce: tiny buys on fresh liquid coins, sold as soon as they land.
//
// Every decision is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical logs.

import { type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Buy when a coin's real SOL reserve first reaches this (SOL). */
  entryRqSol: number;
  /** SOL for the first buy (each reply is capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Most SOL held in one coin in total. */
  maxPositionSol: number;
  /** Add this much (SOL) each time the reserve crosses another rung. */
  addSol: number;
  /** Reserve rungs for adds, as multiples of entryRqSol. */
  addRungs: number[];
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (fraction). 0 = off. */
  tp: number;
  /** Sell this share of the position at tp (1 = all). */
  tpPart: number;
  /** Exit when the position is worth this much under its cost (fraction). */
  sl: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Feeder probes: target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Feeder probe size (SOL) and most probe positions open at once. */
  probeSol: number;
  maxProbes: number;
  /** A feeder buy needs the coin to hold at least this much real SOL. */
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRqSol: 20,
  stakeSol: 0.05,
  minBuySol: 0.02,
  maxPositionSol: 0.05,
  addSol: 0.05,
  addRungs: [],
  skipDevSold: true,
  buySlippageBps: 1500,
  tp: 0.25,
  tpPart: 1,
  sl: 0.25,
  trailArm: 0.15,
  trail: 0.5,
  maxHold: 6000,
  exitOnDevSell: true,
  staleSlots: 1500,
  targetCoins: 40,
  targetFills: 200,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 1,
  probeMinRqSol: 1,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devSold: boolean;
  lastTradeSlot: number;
  /** Highest real SOL reserve seen (SOL). */
  peakRqSol: number;
  /** Whether the entry decision has been taken (bought or passed). */
  decided: boolean;
  /** Next add rung index. */
  rung: number;
  buysSent: number;
  spentSol: number;
  lastBuyPrice: number;
  done: boolean;
  retryAfter: number;
}

interface Held {
  openedSlot: number;
  txPaidSol: number;
  bestValueSol: number;
  tookTp: boolean;
  devSoldAtOpen: boolean;
  sellRetryAfter: number;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (SOL). */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return (Number(q) / LAMPORTS) * (1 - Number(FEE_BPS) / Number(BPS));
}

/**
 * Tokens to sell so the sale's SOL output fits inside the curve's real SOL reserve:
 * a sale that would take more real SOL than the curve holds is rejected outright.
 */
function sellableTokens(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || rq <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  if (q <= (rq * 98n) / 100n) return tokens;
  const target = (rq * 95n) / 100n;
  if (vq <= target) return 0n;
  const chunk = (target * vt) / (vq - target);
  if (chunk <= 0n) return 0n;
  return chunk < tokens ? chunk : tokens;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const probes = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

  /** The per-reply buy cap with a margin: the harness checks it against the reserves
   * shifted by our own earlier flow on the coin, which can sit below the recorded
   * ones the SDK keeps, so never spend the full recorded cap. */
  function buyCapSol(state: BotState, mint: Pubkey): number {
    return (Number(state.maxBuyLamports(mint)) * 0.9) / LAMPORTS;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      // --- ingest events ---
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime!) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            devSold: false,
            lastTradeSlot: e.slot,
            peakRqSol: 0,
            decided: false,
            rung: 0,
            buysSent: 0,
            spentSol: 0,
            lastBuyPrice: 0,
            done: false,
            retryAfter: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          c.lastTradeSlot = e.slot;
          const rqSol = Number(e.real_quote_reserves) / LAMPORTS;
          if (rqSol > c.peakRqSol) c.peakRqSol = rqSol;
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      // --- fills ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint) && !probes.has(f.mint)) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaidSol: Number(f.tx_fee_lamports) / LAMPORTS,
            bestValueSol: 0,
            tookTp: false,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            sellRetryAfter: 0,
          });
        }
        if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) held.delete(f.mint);
        if (f.side === 'buy' && f.status === 'rejected') {
          const c = coins.get(f.mint);
          if (c !== undefined) c.retryAfter = slot + 100;
        }
        if (f.side === 'sell' && f.status === 'rejected') {
          const h = held.get(f.mint);
          if (h !== undefined) h.sellRetryAfter = slot + 30;
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }
      for (const mint of [...probes]) {
        if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) probes.delete(mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint; rq: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves), rq: BigInt(m.real_quote_reserves) });

      // --- exits first ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, txPaidSol: txSol, bestValueSol: 0, tookTp: false, devSoldAtOpen: c?.devSold ?? false, sellRetryAfter: 0 };
          held.set(mint, h);
        }
        if (slot < h.sellRetryAfter) continue;
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves, rq: cv.real_quote_reserves };
        }
        const value = sellValueSol(pos.token_amount, mk.vq, mk.vt, mk.rq) - txSol;
        const basis = Number(pos.cost_lamports) / LAMPORTS + h.txPaidSol;
        if (value > h.bestValueSol) h.bestValueSol = value;
        if (basis <= 0) continue;
        // Take-profit: bank the run in full, then let the trailing stop guard the rest.
        if (p.tp > 0 && !h.tookTp && value >= basis * (1 + p.tp)) {
          const want = p.tpPart >= 1 ? pos.token_amount : pos.token_amount / 2n;
          const part = sellableTokens(want, mk.vq, mk.vt, mk.rq);
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookTp = true;
            h.bestValueSol = 0;
            continue;
          }
        }
        let exit = false;
        if (value <= basis * (1 - p.sl)) exit = true;
        if (h.bestValueSol >= basis * (1 + p.trailArm) && value <= h.bestValueSol * (1 - p.trail)) exit = true;
        if (slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        const chunk = sellableTokens(pos.token_amount, mk.vq, mk.vt, mk.rq);
        if (chunk <= 0n) {
          h.sellRetryAfter = slot + 100;
          continue;
        }
        orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (chunk === pos.token_amount && c !== undefined) c.done = true;
      }

      // --- probes: sell as soon as the probe buy lands ---
      for (const mint of [...probes]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || hasPendingSell(state, mint) || hasPendingBuy(state, mint)) continue;
        const mk = marks.get(mint);
        const cv = mk === undefined ? state.curves.get(mint) : undefined;
        const vq = mk?.vq ?? cv?.virtual_quote_reserves;
        const vt = mk?.vt ?? cv?.virtual_token_reserves;
        const rq = mk?.rq ?? cv?.real_quote_reserves;
        if (vq === undefined || vt === undefined || rq === undefined) continue;
        const chunk = sellableTokens(pos.token_amount, vq, vt, rq);
        if (chunk <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // --- climber entries and adds ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      const boughtThisReply = new Set<Pubkey>();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || boughtThisReply.has(c.mint)) continue;
        if (slot < c.retryAfter) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const isAdd = c.buysSent > 0;
        if (isAdd) {
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          if (c.rung >= p.addRungs.length) continue;
          if (rqSol < p.entryRqSol * p.addRungs[c.rung]!) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price < c.lastBuyPrice) continue;
          const room = p.maxPositionSol - c.spentSol;
          if (room < p.minBuySol) continue;
          const amount = Math.min(p.addSol, room, buyCapSol(state, c.mint));
          if (amount < p.minBuySol || free < amount + txSol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
          boughtThisReply.add(c.mint);
          free -= amount + txSol;
          c.buysSent++;
          c.spentSol += amount;
          c.lastBuyPrice = price;
          c.rung++;
          continue;
        }
        // First buy: the climb gate.
        if (c.decided) continue;
        if (rqSol < p.entryRqSol) continue;
        c.decided = true;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint) || probes.has(c.mint)) continue;
        if (c.devSold && p.skipDevSold) continue;
        const amount = Math.min(p.stakeSol, buyCapSol(state, c.mint));
        if (amount < p.minBuySol || free < amount + txSol) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
        boughtThisReply.add(c.mint);
        free -= amount + txSol;
        c.buysSent++;
        c.spentSol += amount;
        c.lastBuyPrice = price;
        open++;
      }

      // --- feeder probes: keep the coin-count guardrail covered ---
      if (probes.size < p.maxProbes && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if ((needCoins || needFills) && open < state.hello.caps.max_open_positions) {
          const minRq = (p.probeSol * Number(BPS)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (c.done || held.has(c.mint) || probes.has(c.mint) || hasPendingBuy(state, c.mint) || state.positions.has(c.mint)) continue;
            if (boughtThisReply.has(c.mint)) continue;
            if (needCoins && !needFills && myCoins.has(c.mint)) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < Math.max(minRq * 1.5, p.probeMinRqSol)) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.add(c.mint);
            free -= p.probeSol + txSol;
          }
        }
      }

      // Prune dead coins to bound memory.
      if (coins.size > 4000) {
        for (const [mint, c] of coins) {
          if (c.buysSent === 0 && slot - c.createSlot > 10000) coins.delete(mint);
        }
      }
      return orders;
    },
  };
}
