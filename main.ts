// Bounce-confirmed snap-back bot for the pump.fun 6H paper sprint.
//
// Regime baked in at build time (14 Dec 2026 morning, checked before entry):
// Fear & Greed 6-7 (Extreme Fear), BTC roughly flat, SOL soft. In that tape
// chasing breakouts is how paper accounts die, so this bot only buys dips --
// and only after the dip has already started to heal. The hello message sets
// the caps, every batch carries events plus fills, orders go out per slot,
// and nothing here reads a clock, the network, or a random source: the same
// batch stream always produces the same orders.
//
// How this variant differs from a plain snap-back:
//   * 0.20 SOL ticket, skipped when the per-order reserve cap shrinks it
//     below 0.08 SOL (thin coins are not worth the fees),
//   * an 18-45% dip must bounce at least 5% off its trough AND show
//     1.6x buy-volume dominance from at least 5 distinct recent buyers,
//   * +8% take-profit, -6% stop, 3% trail armed at +5.5%, ~65m max hold,
//   * a stale-position exit frees the slot when a trade goes nowhere,
//   * guardrail probes run early and cheaply (0.012 SOL round trips on
//     liquid, stable coins) until 26 distinct coins have round-tripped,
//     instead of gambling on where the window ends.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- strategy parameters (slots are ~0.4s; 150 slots ~ 1 minute) ---
const TICKET = 200_000_000n; // 0.20 SOL per strategy entry
const MIN_TICKET = 80_000_000n; // skip entries the reserve cap shrinks below this
const DIP_MIN = 0.18; // at least 18% below the rolling peak
const DIP_MAX = 0.45; // deeper than 45% reads as a rug, not a dip
const BOUNCE_MIN = 0.05; // price must be 5% off the trough already
const PEAK_MAX_AGE = 1200; // peak within ~8 minutes
const REAL_MIN_SOL = 10; // bonding-curve SOL reserve bounds for entry
const REAL_MAX_SOL = 70;
const MIN_TRADES = 60;
const RECENT_SLOTS = 250; // buy/sell volume lookback (~100s)
const BUY_DOMINANCE = 1.6; // recent buy SOL >= 1.6x recent sell SOL
const MIN_RECENT_BUYERS = 5;
const TAKE_PROFIT = 0.08;
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.055;
const TRAIL_GAP = 0.03;
const MAX_HOLD_SLOTS = 9750; // ~65 minutes
const STALE_SLOTS = 4500; // ~30 minutes going nowhere -> leave
const MAX_STRATEGY_POSITIONS = 3; // spare slots stay free for probes
const ENTRY_SPACING_SLOTS = 300;
const REENTRY_COOLDOWN = 9000;
const MAX_ENTRIES_PER_MINT = 1;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 2000;
const SELL_RETRY_SLIPPAGE_BPS = 3500;

// --- guardrail probes: >=20 coins round-tripped at >=0.01 SOL ---
const PROBE_TICKET = 12_000_000n; // 0.012 SOL
const PROBE_TARGET_RT = 26; // buffer above the 20-coin bar
const PROBE_START_ELAPSED = 1200; // let real entries go first (~8 min)
const PROBE_SPACING_SLOTS = 60;
const PROBE_REAL_MIN_SOL = 15;

interface RecentTrade {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
}

interface CoinWatch {
  peak: number;
  peakSlot: number;
  trough: number;
  troughSlot: number;
  lastPrice: number;
  lastSlot: number;
  lastWasBuy: boolean;
  trades: number;
  recent: RecentTrade[];
  entries: number;
  cooldownUntil: number;
}

interface OpenTrade {
  entrySlot: number;
  peakPnl: number;
  probe: boolean;
  sellSentSlot: number; // -1 when no sell is in flight
  sellAttempts: number;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const buyFilled = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // ...that also have a filled sell
const probeMints = new Set<string>();
let firstSlot = -1;
let lastEntrySlot = -100000;
let lastProbeSlot = -100000;
let lastPruneSlot = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / 1e9 : 0;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const vt = Number(e.virtual_token_reserves);
    if (vt <= 0) continue;
    const price = Number(e.virtual_quote_reserves) / vt;
    let w = watch.get(e.mint);
    if (!w) {
      w = {
        peak: price, peakSlot: e.slot, trough: price, troughSlot: e.slot,
        lastPrice: price, lastSlot: e.slot, lastWasBuy: e.is_buy,
        trades: 0, recent: [], entries: 0, cooldownUntil: 0,
      };
      watch.set(e.mint, w);
    }
    // A stale peak stops describing "the dip": roll it forward.
    if (e.slot - w.peakSlot > 2400 && price < w.peak) {
      w.peak = price; w.peakSlot = e.slot; w.trough = price; w.troughSlot = e.slot;
    }
    if (price >= w.peak) {
      w.peak = price; w.peakSlot = e.slot; w.trough = price; w.troughSlot = e.slot;
    } else if (price <= w.trough) {
      w.trough = price; w.troughSlot = e.slot;
    }
    w.lastPrice = price;
    w.lastSlot = e.slot;
    w.lastWasBuy = e.is_buy;
    w.trades += 1;
    const sol = Number(e.quote_amount) / 1e9;
    w.recent.push({
      slot: e.slot,
      buySol: e.is_buy ? sol : 0,
      sellSol: e.is_buy ? 0 : sol,
      user: e.user,
    });
    while (w.recent.length > 0 && e.slot - w.recent[0].slot > RECENT_SLOTS) w.recent.shift();
    if (w.recent.length > 600) w.recent.splice(0, w.recent.length - 600);
  }
}

function noteFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A refused/failed sell frees the dedup latch so we can retry wider.
      const t = open.get(f.mint);
      if (f.side === 'sell' && t) t.sellSentSlot = -1;
      continue;
    }
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
      buyFilled.add(f.mint);
    }
    if (f.side === 'sell' && buyFilled.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }
}

function grossPnl(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  if (!pos || pos.cost_lamports === 0n) return null;
  const price = priceOf(state, mint);
  if (price <= 0) return null;
  const valueLamports = Number(pos.token_amount) * price;
  return valueLamports / Number(pos.cost_lamports) - 1;
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    let t = open.get(mint);
    if (!t) {
      // Position we did not record (should not happen): adopt it as a
      // strategy trade starting now so exits still apply.
      t = { entrySlot: slot, peakPnl: 0, probe: probeMints.has(mint), sellSentSlot: -1, sellAttempts: 0 };
      open.set(mint, t);
    }
    if (t.sellSentSlot >= 0 && slot - t.sellSentSlot < 30) continue; // dedup sells
    const curve = state.curves.get(mint);
    if (curve?.complete) continue;
    const pnl = grossPnl(state, mint);
    if (pnl === null) continue;
    if (pnl > t.peakPnl) t.peakPnl = pnl;
    const held = slot - t.entrySlot;
    let reason = '';
    if (t.probe) reason = 'probe round trip';
    else if (pnl >= TAKE_PROFIT) reason = 'take profit';
    else if (pnl <= STOP_LOSS) reason = 'stop loss';
    else if (t.peakPnl >= TRAIL_ARM && pnl <= t.peakPnl - TRAIL_GAP) reason = 'trailing stop';
    else if (held >= MAX_HOLD_SLOTS) reason = 'max hold';
    else if (held >= STALE_SLOTS && pnl > -0.015 && pnl < 0.015) reason = 'stale';
    else if (held >= 7500 && pnl < -0.05) reason = 'slow bleed';
    if (!reason) continue;
    t.sellSentSlot = slot;
    t.sellAttempts += 1;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: t.sellAttempts > 1 ? SELL_RETRY_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
    });
  }
  // Drop bookkeeping for positions that are gone.
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint)) {
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!pendingBuy) open.delete(mint);
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  ticket: bigint;
}

function strategyCandidate(state: BotState, slot: number): Candidate | null {
  let best: Candidate | null = null;
  for (const [mint, w] of watch) {
    if (state.positions.has(mint) || open.has(mint)) continue;
    if (w.entries >= MAX_ENTRIES_PER_MINT || slot < w.cooldownUntil) continue;
    if (w.trades < MIN_TRADES || slot - w.lastSlot > 150) continue;
    if (slot - w.peakSlot > PEAK_MAX_AGE || w.peak <= 0 || w.trough <= 0) continue;
    const dip = 1 - w.lastPrice / w.peak;
    if (dip < DIP_MIN || dip > DIP_MAX) continue;
    const bounce = w.lastPrice / w.trough - 1;
    if (bounce < BOUNCE_MIN) continue;
    if (slot - w.troughSlot > 600) continue; // bounce must be fresh
    const real = realSol(state, mint);
    if (real < REAL_MIN_SOL || real > REAL_MAX_SOL) continue;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const r of w.recent) {
      buySol += r.buySol;
      sellSol += r.sellSol;
      if (r.buySol > 0) buyers.add(r.user);
    }
    if (buyers.size < MIN_RECENT_BUYERS) continue;
    if (buySol < BUY_DOMINANCE * Math.max(sellSol, 0.01)) continue;
    if (!w.lastWasBuy && bounce < 0.06) continue;
    const cap = state.maxBuyLamports(mint);
    const ticket = TICKET < (cap * 88n) / 100n ? TICKET : (cap * 88n) / 100n;
    if (ticket < MIN_TICKET) continue;
    // Prefer mid-depth dips with a real bounce, deep liquidity, broad buying.
    const score =
      dip * 2 + bounce * 3 + Math.min(real, 50) / 100 + buyers.size / 50 +
      Math.min(buySol / Math.max(sellSol, 0.01), 4) / 10;
    if (!best || score > best.score || (score === best.score && mint < best.mint)) {
      best = { mint, score, ticket };
    }
  }
  return best;
}

function probeCandidate(state: BotState, slot: number): string | null {
  let best: string | null = null;
  let bestReal = 0;
  for (const [mint, w] of watch) {
    if (roundTripped.has(mint) || probeMints.has(mint)) continue;
    if (state.positions.has(mint) || open.has(mint)) continue;
    if (w.trades < 50 || slot - w.lastSlot > 100) continue;
    const real = realSol(state, mint);
    if (real < PROBE_REAL_MIN_SOL || real > REAL_MAX_SOL) continue;
    // Stability: recent price range must be calm so the probe costs ~fees only.
    if (w.peak <= 0 || w.lastPrice / w.peak < 0.94) continue;
    if (state.maxBuyLamports(mint) < PROBE_TICKET * 2n) continue;
    if (real > bestReal || (real === bestReal && best !== null && mint < best)) {
      best = mint;
      bestReal = real;
    }
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    observe(batch);
    noteFills(batch);

    const orders: OrderInput[] = exitOrders(state, slot);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const committed = state.committedPositionCount();
    const freeCash = state.freeCashLamports();
    const elapsed = slot - firstSlot;

    // One fresh strategy entry at a time, spaced out, slot reserved for probes.
    const strategyOpen = [...open.values()].filter((t) => !t.probe).length;
    if (
      orders.length < maxOrders &&
      committed < state.hello.caps.max_open_positions &&
      strategyOpen < MAX_STRATEGY_POSITIONS &&
      slot - lastEntrySlot >= ENTRY_SPACING_SLOTS &&
      freeCash > TICKET + SOL / 10n
    ) {
      const cand = strategyCandidate(state, slot);
      if (cand) {
        const w = watch.get(cand.mint);
        if (w) {
          w.entries += 1;
          w.cooldownUntil = slot + REENTRY_COOLDOWN;
        }
        open.set(cand.mint, {
          entrySlot: slot, peakPnl: 0, probe: false, sellSentSlot: -1, sellAttempts: 0,
        });
        lastEntrySlot = slot;
        orders.push({
          side: 'buy', mint: cand.mint, quote_lamports: cand.ticket,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // Guardrail probes: cheap, early, one at a time, only in a free slot.
    const probesInFlight = [...open.values()].filter((t) => t.probe).length;
    if (
      orders.length < maxOrders &&
      elapsed >= PROBE_START_ELAPSED &&
      roundTripped.size + probesInFlight < PROBE_TARGET_RT &&
      committed + (orders.some((o) => o.side === 'buy') ? 1 : 0) <
        state.hello.caps.max_open_positions &&
      slot - lastProbeSlot >= PROBE_SPACING_SLOTS &&
      freeCash > PROBE_TICKET + SOL / 10n
    ) {
      const mint = probeCandidate(state, slot);
      if (mint) {
        probeMints.add(mint);
        open.set(mint, {
          entrySlot: slot, peakPnl: 0, probe: true, sellSentSlot: -1, sellAttempts: 0,
        });
        lastProbeSlot = slot;
        orders.push({
          side: 'buy', mint, quote_lamports: PROBE_TICKET,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // Prune dead watches so a 6-hour stream stays light.
    if (slot - lastPruneSlot > 3000) {
      lastPruneSlot = slot;
      for (const [mint, w] of watch) {
        if (slot - w.lastSlot > 9000 && !state.positions.has(mint) && !open.has(mint)) {
          watch.delete(mint);
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
