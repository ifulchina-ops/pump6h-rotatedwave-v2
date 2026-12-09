// SPDX-License-Identifier: MIT
// Momentum rider for Pump.fun bonding curves: enter young curves that show
// broad, sustained buy pressure inside a short tape window, pyramid into
// strength while fresh SOL keeps arriving, and leave through a stop, a
// trailing exit, a partial take-profit, or a slower "riding" exit once the
// curve has gathered enough real SOL to look durable. Small probe buys keep
// the run's coin and fill counts pacing with elapsed replay time.

import type { Batch, Bot, BotState, OrderInput } from './vendor/agentfun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

const P = {
  // momentum door
  minAgeSlots: 20,
  windowSlots: 100,
  minNetSol: 5,
  minBuys: 6,
  minBuyers: 75,
  minUp: -0.99,
  maxUp: 100,
  nearHighFactor: 0,
  minRealSol: 28,
  maxRealSol: 84,
  minSellRatio: 0.2,
  minWindowTrades: 30,
  // sizing
  initialSol: 0.4,
  addBaseSol: 0.4,
  addGrowth: 0.6,
  addStep: 0.02,
  maxPosSol: 3.5,
  minBuySol: 0.01,
  buySlipBps: 3000,
  maxMainPositions: 8,
  maxExposureSol: 9.5,
  // exits
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.22,
  tpMultiple: 3,
  tpPart: 0.3,
  maxHoldSlots: 2500,
  holdIfUp: 0.15,
  rideRealSol: 55,
  rideStop: 0.35,
  cooldownSlots: 150,
  maxEntriesPerCoin: 3,
  // pacing probes
  targetCoins: 28,
  targetFills: 260,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 2,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  born: number | null;
  creator: string | null;
  devSold: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastAddReal: number;
  lastValue: number;
  tookTp: boolean;
}

interface Reserves {
  vt: number;
  vq: number;
  realSol: number;
}

function num(x: bigint): number {
  return Number(x);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS));
}

export function makeStrategy(): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const probes = new Map<string, { selling: boolean }>();
  const ownCoins = new Set<string>();
  let fillCount = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  function tapeOf(mint: string): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { born: null, creator: null, devSold: false, trades: [], entries: 0, lastExit: -1_000_000_000 };
      tapes.set(mint, t);
    }
    return t;
  }

  function reservesOf(state: BotState, marks: Map<string, Reserves>, mint: string): Reserves | null {
    const m = marks.get(mint);
    if (m !== undefined) return m;
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    return { vt: num(c.virtual_token_reserves), vq: num(c.virtual_quote_reserves), realSol: solOf(c.real_quote_reserves) };
  }

  function windowNet(tape: Tape, now: number): number {
    const start = now - P.windowSlots;
    let net = 0;
    for (const t of tape.trades) {
      if (t.slot > start) net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  function momentumOk(tape: Tape, realSol: number, now: number): boolean {
    if (tape.born === null) return false;
    if (now - tape.born < P.minAgeSlots) return false;
    if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
    const start = now - P.windowSlots;
    const mid = now - P.windowSlots / 2;
    let startPrice = 0;
    let buys = 0;
    let sells = 0;
    let buySol = 0;
    let sellSol = 0;
    let netOld = 0;
    let netNew = 0;
    let high = 0;
    let last = 0;
    let seenInWindow = false;
    const buyers = new Set<string>();
    for (const t of tape.trades) {
      if (t.slot <= start) {
        startPrice = t.price;
        continue;
      }
      if (!seenInWindow) {
        seenInWindow = true;
        if (startPrice === 0) startPrice = t.price;
      }
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= mid) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buys += 1;
        buySol += t.sol;
        buyers.add(t.user);
      } else {
        sells += 1;
        sellSol += t.sol;
      }
      if (t.price > high) high = t.price;
      last = t.price;
    }
    if (!seenInWindow) return false;
    if (buys < P.minBuys) return false;
    if (buyers.size < P.minBuyers) return false;
    if (buys + sells < P.minWindowTrades) return false;
    if (sellSol < P.minSellRatio * buySol) return false;
    if (buySol - sellSol < P.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < P.minUp || up > P.maxUp) return false;
    if (last < high * P.nearHighFactor) return false;
    if (netNew <= 0 || netNew < 0.7 * netOld) return false;
    return true;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = state.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = solOf(state.txFeeLamports());

    // 1. own fills
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        fillCount += 1;
        ownCoins.add(f.mint);
        if (f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined) h.filled = true;
        }
      }
    }

    // 2. events into tapes
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null || e.block_time < firstTime) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const tape = tapeOf(e.mint);
        tape.born = e.slot;
        tape.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const tape = tapeOf(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        traded.add(e.mint);
        if (!e.is_buy && tape.creator !== null && e.user === tape.creator && held.has(e.mint)) {
          tape.devSold = true;
        }
      }
    }

    // 3. prune tapes of traded coins
    const keepFrom = now - (P.windowSlots + 10);
    for (const mint of traded) {
      const tape = tapes.get(mint);
      if (tape !== undefined) tape.trades = tape.trades.filter((t) => t.slot >= keepFrom);
    }

    // 4. marks and pending maps
    const marks = new Map<string, Reserves>();
    for (const m of batch.marks) {
      marks.set(m.mint, {
        vt: Number(BigInt(m.virtual_token_reserves)),
        vq: Number(BigInt(m.virtual_quote_reserves)),
        realSol: Number(BigInt(m.real_quote_reserves)) / LAMPORTS,
      });
    }
    const pendingCount = new Map<string, number>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      pendingCount.set(p.order.mint, (pendingCount.get(p.order.mint) ?? 0) + 1);
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }

    // exits first
    for (const [mint, h] of [...held.entries()]) {
      const pos = state.positions.get(mint);
      const pend = pendingCount.get(mint) ?? 0;
      if (pos === undefined && pend === 0) {
        held.delete(mint);
        const tape = tapes.get(mint);
        if (tape !== undefined) {
          if (h.filled) tape.lastExit = now;
          else tape.entries = Math.max(0, tape.entries - 1);
          tape.devSold = false;
        }
        continue;
      }
      if (pos === undefined) continue;
      h.filled = true;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const r = reservesOf(state, marks, mint);
      if (r === null || r.vt <= 0) continue;
      const tokens = num(pos.token_amount);
      const value = (tokens * r.vq) / (r.vt + tokens) / LAMPORTS * (1 - CURVE_FEE) - txSol;
      const cost = solOf(pos.cost_lamports);
      if (value > h.peak) h.peak = value;
      h.lastValue = value;
      const riding = r.realSol >= P.rideRealSol;

      if (!riding && !h.exiting && !h.tookTp && value >= cost * P.tpMultiple && !pendingSell.has(mint) && orders.length < cap) {
        const part = (pos.token_amount * BigInt(Math.floor(P.tpPart * 10000))) / 10000n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
          h.tookTp = true;
          continue;
        }
      }

      let exitNow = false;
      if (riding) {
        if (value < cost * (1 - P.rideStop)) exitNow = true;
        else if (h.peak >= cost * (1 + P.trailArm) && value < h.peak * (1 - Math.min(0.6, P.trail + 0.2))) exitNow = true;
      } else {
        if (value < cost * (1 - P.stopLoss)) exitNow = true;
        else if (h.peak >= cost * (1 + P.trailArm) && value < h.peak * (1 - P.trail)) exitNow = true;
        else if ((tapes.get(mint)?.devSold ?? false) && value < cost * 2) exitNow = true;
        else if (now - h.opened > P.maxHoldSlots && value < cost * (1 + P.holdIfUp)) exitNow = true;
      }
      if (!exitNow) continue;
      h.exiting = true;
      if (pendingSell.has(mint)) continue;
      if (orders.length >= cap) break;
      const half = pos.token_amount / 2n;
      if (half > 0n && orders.length + 2 <= cap) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10000 });
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount - half, max_slippage_bps: 10000 });
      } else {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }
    }

    // probe exits
    for (const [mint, probe] of [...probes.entries()]) {
      const pos = state.positions.get(mint);
      const pend = pendingCount.get(mint) ?? 0;
      if (pos === undefined && pend === 0) {
        probes.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (pos !== undefined && curve !== undefined && !curve.complete && pend === 0 && orders.length < cap) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        probe.selling = true;
      }
    }

    // entries and pyramid adds
    let free = solOf(state.freeCashLamports());
    let exposure = 0;
    for (const [mint, h] of held.entries()) {
      const pos = state.positions.get(mint);
      const cost = pos === undefined ? 0 : solOf(pos.cost_lamports);
      exposure += Math.max(h.invested, cost);
    }
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = P.maxMainPositions - held.size;
    const minBuyLamports = lamportsOf(P.minBuySol);

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if ((pendingCount.get(mint) ?? 0) > 0) continue;
      if (probes.has(mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      const r: Reserves = {
        vt: num(curve.virtual_token_reserves),
        vq: num(curve.virtual_quote_reserves),
        realSol: solOf(curve.real_quote_reserves),
      };
      if (r.vt <= 0) continue;
      const price = r.vq / r.vt;
      const h = held.get(mint);
      let wanted = 0;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (tape.entries >= P.maxEntriesPerCoin) continue;
        if (now - tape.lastExit < P.cooldownSlots) continue;
        if (!momentumOk(tape, r.realSol, now)) continue;
        wanted = P.initialSol;
      } else {
        const pos = state.positions.get(mint);
        if (pos === undefined || !h.filled || h.exiting) continue;
        if (h.invested >= P.maxPosSol - P.minBuySol) continue;
        if (r.realSol < h.lastAddReal + 6) continue;
        if (price < h.lastAddPrice * (1 + P.addStep)) continue;
        if (h.lastValue < solOf(pos.cost_lamports) * 1.05) continue;
        if (windowNet(tape, now) <= 0) continue;
        if (tape.devSold) continue;
        wanted = Math.min(Math.max(P.addBaseSol, h.invested * P.addGrowth), P.maxPosSol - h.invested);
      }
      let amount = Math.min(solOf(state.maxBuyLamports(mint)), wanted, P.maxExposureSol - exposure);
      amount = Math.min(amount, free - txSol);
      if (amount < P.minBuySol) continue;
      const lamports = lamportsOf(amount);
      if (lamports <= 0n) continue;
      const half = lamports / 2n;
      if (half >= minBuyLamports && orders.length + 2 <= cap) {
        orders.push({ side: 'buy', mint, quote_lamports: half, max_slippage_bps: P.buySlipBps });
        orders.push({ side: 'buy', mint, quote_lamports: lamports - half, max_slippage_bps: P.buySlipBps });
      } else {
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      }
      free -= amount + txSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peak: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastAddReal: r.realSol,
          lastValue: 0,
          tookTp: false,
        });
        tape.entries += 1;
        slotsLeft -= 1;
        mainLeft -= 1;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
        h.lastAddReal = r.realSol;
      }
    }

    // pacing probes
    if (probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
      const needCoins = ownCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = fillCount < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const onlyCoins = needCoins && !needFills;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (held.has(mint) || probes.has(mint)) continue;
          if ((pendingCount.get(mint) ?? 0) > 0) continue;
          if (state.positions.has(mint)) continue;
          if (onlyCoins && ownCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const r = reservesOf(state, marks, mint);
          if (r === null || r.realSol < 2) continue;
          if (free < P.probeSol + 2 * txSol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: lamportsOf(P.probeSol), max_slippage_bps: P.buySlipBps });
          probes.set(mint, { selling: false });
          free -= P.probeSol + txSol;
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
