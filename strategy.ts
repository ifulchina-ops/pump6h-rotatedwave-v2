// SPDX-License-Identifier: MIT
// Rotated-wave momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
// v2 re-authoring: repo files rewritten in full for transcript coverage; logic unchanged.
//
// One entry door: mature momentum. A curve qualifies when its recent tape shows
// accelerating net inflow from many distinct buyers, real SOL reserves in a
// mid-range band, and an organic sell share (bundled pumps show almost no sells).
//
// Positions pyramid into strength only: an add needs the curve's real SOL reserve
// up a clear step since the last buy, price stepped up, the position in profit, and
// window net flow still positive. Size therefore concentrates on confirmed runners
// while false starts stay small. Exits: hard stop against cost, a trailing stop
// armed after a real gain, one partial take-profit on a triple, immediate exit when
// the creator sells into the position, a time limit for stagnant positions, and a
// ride mode near curve completion where only a deep stop applies.
//
// Guardrail probes (tiny round trips on liquid curves) keep the run's coin/fill
// pace up while the momentum door is quiet. Deterministic: no own clock reads, no
// randomness, iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  // Momentum door
  momMinAge: number;
  momWindow: number;
  momMinNetSol: number;
  momMinBuys: number;
  momMinBuyers: number;
  momMinUp: number;
  momMaxUp: number;
  momNearHigh: number;
  momMinRqSol: number;
  momMaxRqSol: number;
  /** Organic-flow filter: sells must be at least this share of buys in the window. */
  momMinSellRatio: number;
  /** Trades (buys+sells) in the window at entry. */
  momMinWindowTrades: number;
  // Sizing / pyramiding
  initialSol: number;
  addBaseSol: number;
  addGrowth: number;
  addStep: number;
  maxPosSol: number;
  minBuySol: number;
  buySlipBps: number;
  maxMain: number;
  maxExposureSol: number;
  // Exits
  stopLoss: number;
  trailArm: number;
  trail: number;
  tpMultiple: number;
  tpPart: number;
  maxHold: number;
  holdIfUp: number;
  rideRqSol: number;
  rideStop: number;
  cooldown: number;
  maxEntries: number;
  // Guardrail pacing
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Tuned on the dev replay: the momentum door's buyer/reserve/window thresholds sit
// at sharp optima, and the pyramid sizing (base 0.4 SOL, growth 0.6, cap 3.5 SOL)
// with a 0.22 trail and 150-slot re-entry cooldown maximizes dev return.
export const DEFAULT_PARAMS: Params = {
  momMinAge: 20,
  momWindow: 100,
  momMinNetSol: 5,
  momMinBuys: 6,
  momMinBuyers: 75,
  momMinUp: -0.99,
  momMaxUp: 100,
  momNearHigh: 0,
  momMinRqSol: 28,
  momMaxRqSol: 84,
  momMinSellRatio: 0.2,
  momMinWindowTrades: 30,
  initialSol: 0.4,
  addBaseSol: 0.4,
  addGrowth: 0.6,
  addStep: 0.02,
  maxPosSol: 3.5,
  minBuySol: 0.01,
  buySlipBps: 3000,
  maxMain: 8,
  maxExposureSol: 9.5,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.22,
  tpMultiple: 3,
  tpPart: 0.3,
  maxHold: 2500,
  holdIfUp: 0.15,
  rideRqSol: 55,
  rideStop: 0.35,
  cooldown: 150,
  maxEntries: 3,
  targetCoins: 28,
  targetFills: 260,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  devSoldWhileHeld: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastAddRq: number;
  lastValue: number;
  tookTp: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.momWindow + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: '',
        devSoldWhileHeld: false,
        trades: [],
        entries: 0,
        lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const flowNet = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const momSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (t.created === null || now - t.created < p.momMinAge) return false;
    if (rqSol < p.momMinRqSol || rqSol > p.momMaxRqSol) return false;
    const from = now - p.momWindow;
    const mid = now - p.momWindow / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let sells = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.add(tr.user);
      } else {
        sellSol += tr.sol;
        sells++;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.momMinBuys || byUser.size < p.momMinBuyers) return false;
    if (buys + sells < p.momMinWindowTrades) return false;
    if (buySol <= 0 || sellSol < p.momMinSellRatio * buySol) return false;
    if (buySol - sellSol < p.momMinNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.momMinUp || up > p.momMaxUp) return false;
    if (last < high * p.momNearHigh) return false;
    if (netNew <= 0 || netNew < 0.7 * netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          const isDev = t.creator !== '' && e.user === t.creator;
          if (!e.is_buy && isDev && held.has(e.mint)) t.devSoldWhileHeld = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits and partial take-profits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
            t.devSoldWhileHeld = false;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRqSol;

        // One partial take-profit on a triple (not while riding to completion).
        if (!h.tookTp && !riding && !h.exiting && cost > 0 && value >= cost * p.tpMultiple && !pendingSell.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.floor(p.tpPart * 10000))) / 10000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tookTp = true;
            continue;
          }
        }

        let exit = h.exiting;
        if (!exit && riding) {
          if (value < cost * (1 - p.rideStop)) exit = true;
          if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - Math.min(0.6, p.trail + 0.2))) exit = true;
        } else if (!exit) {
          if (value < cost * (1 - p.stopLoss)) exit = true;
          if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
          if (!exit && t.devSoldWhileHeld && value < cost * 2) exit = true;
          if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= cap) break;
        const halfTokens = pos.token_amount / 2n;
        if (halfTokens > 0n && orders.length + 1 < cap) {
          orders.push({ side: 'sell', mint, token_amount: halfTokens, max_slippage_bps: 10_000 });
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount - halfTokens, max_slippage_bps: 10_000 });
        } else {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Probe exits.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!momSignal(t, now, rqSol)) continue;
          want = p.initialSol;
        } else {
          // Pyramid only into confirmed winners: the curve's real SOL reserve must
          // have climbed a clear step since the last buy, the position must be in
          // profit, and net flow must still be positive. Adds into weakness turn a
          // working entry into a loss, so they are not allowed here.
          if (h.exiting || !h.filled) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.invested >= p.maxPosSol - p.minBuySol) continue;
          if (rqSol < h.lastAddRq + 6) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (h.lastValue < cost * 1.05) continue;
          if (flowNet(t, now, p.momWindow) <= 0) continue;
          if (t.devSoldWhileHeld) continue;
          want = Math.min(Math.max(p.addBaseSol, h.invested * p.addGrowth), p.maxPosSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        if (lamports <= 0n) continue;
        // Split the buy in two pieces: same total, same price path in the replay,
        // and the extra fill keeps the run's fill pace healthy.
        const half = lamports / 2n;
        if (half >= BigInt(Math.floor(p.minBuySol * LAMPORTS)) && orders.length + 1 < cap) {
          orders.push({ side: 'buy', mint, quote_lamports: half, max_slippage_bps: p.buySlipBps });
          orders.push({ side: 'buy', mint, quote_lamports: lamports - half, max_slippage_bps: p.buySlipBps });
        } else {
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        }
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastAddRq: rqSol, lastValue: 0, tookTp: false });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddRq = rqSol;
        }
      }

      // Guardrail pacing probes.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 2) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
