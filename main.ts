// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Paper trading only: this program speaks the replay harness protocol on
// stdin/stdout (hello -> batch/orders -> done). It holds no keys, signs
// nothing, and never touches a network or real funds.
//
// Strategy in one paragraph: two sleeves, because chasing a vertical pump
// after it has already moved is how paper money dies on bonding curves.
// (1) EARLY: a brand-new curve (age <= ~450 slots) that already pulled in
// several SOL from many distinct buyers with almost no selling — small
// ticket, fast mechanical exit, let the occasional runner pay for the many
// small losses. (2) QUIET: an established curve (8-60 SOL real) drifting
// gently up on balanced-but-buy-leaning flow — accumulation, not euphoria —
// with a larger ticket and room for a tail winner. Exits are mechanical:
// take-profit, stop-loss, trailing stop, time stop, stale/creator/sell-
// pressure exits. A late-window "qualifier" mode loosens entry only enough
// to reach the 20-coin round-trip guardrail if both sleeves stay too quiet.
//
// Determinism: no clock, no environment, no Math.random. Every decision is
// a pure function of the hello/batch stream, so two runs of the same replay
// produce byte-identical order logs.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

// ---- risk / sizing knobs -------------------------------------------------
const QUIET_TICKET_SOL = 0.5; // established-curve size (reserve cap binds)
const EARLY_TICKET_SOL = 0.025; // new-curve size: guardrail fuel, kept tiny
const QUALIFIER_TICKET_SOL = 0.02; // guardrail size: just over the 0.01 bar
const MAX_TICKET_SOL = 0.5;
const MIN_TICKET_SOL = 0.015; // below this, fees eat the trade
const CASH_FLOOR_SOL = 1.0; // never commit the last SOL of paper cash
const MAX_EARLY_OPEN = 3; // keep slots free for the quiet sleeve

// ---- entry filter knobs --------------------------------------------------
const LOOKBACK_SLOTS = 900; // ~6 minutes of slots for momentum/flow
const FRESH_SLOTS = 450; // last trade must be this recent
const COOLDOWN_SLOTS = 3600; // after exiting a mint, leave it alone
const MAX_ENTRIES_PER_MINT = 1; // one shot per coin; no revenge re-entry
const MAX_SELL_SHARE_SINGLE = 0.45; // one wallet dumping = walk away
// Early sleeve: new curve, real demand, almost no selling yet.
const EARLY_MAX_AGE = 450;
const EARLY_MIN_REAL = 1.5;
const EARLY_MAX_REAL = 9;
const EARLY_MIN_BUY_SHARE = 0.78;
const EARLY_MIN_BUYERS = 6;
const EARLY_MAX_MOMENTUM = 0.65;
// Quiet sleeve: established curve, gentle drift up, balanced flow.
const QUIET_MIN_REAL = 8;
const QUIET_MAX_REAL = 60;
const QUIET_MIN_MOMENTUM = -0.02;
const QUIET_MAX_MOMENTUM = 0.15;
const QUIET_MIN_BUY_SHARE = 0.56;
const QUIET_MAX_BUY_SHARE = 0.75; // hotter than this is euphoria, not quiet
const QUIET_MIN_BUYERS = 6;
const QUIET_MIN_RECENT_TRADES = 8;
const QUIET_MAX_FROM_PEAK = -0.4; // deeper than -40% off peak: falling knife

// ---- exit knobs (per sleeve) ---------------------------------------------
interface ExitRules {
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  timeStopSlots: number;
}
const EARLY_EXITS: ExitRules = {
  takeProfit: 0.7, stopLoss: -0.18, trailArm: 0.25, trailGiveback: 0.16,
  timeStopSlots: 600,
};
const QUIET_EXITS: ExitRules = {
  takeProfit: 0.8, stopLoss: -0.1, trailArm: 0.25, trailGiveback: 0.15,
  timeStopSlots: 2700,
};
const STALE_SLOTS = 900; // no trades at all while holding: get out
const SELL_PRESSURE_EXIT = 0.72; // recent flow mostly sells while holding

// ---- guardrail pacing ----------------------------------------------------
// The bar is a >=0.01 SOL round trip on >=20 coins. Slots are the only clock
// the bot may read, so pace entries against elapsed slots: if distinct
// coins traded lag the schedule, relax the filter in steps.
const GUARDRAIL_COINS = 20;
const PACE_TARGET_COINS = 24; // a small buffer over the bar, then stop chasing
const PACE_SLOTS_PER_COIN = 2000; // 24 coins by ~48k slots (inside a 6h run)

interface FlowPoint {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyer: string;
  seller: string;
}

interface MintStats {
  points: FlowPoint[];
  creator: string;
  creatorSold: boolean;
  firstSeenSlot: number;
  lastTradeSlot: number;
  peakPrice: number;
  entries: number;
  cooldownUntil: number;
  banned: boolean;
}

type Sleeve = "early" | "quiet";

interface OpenTrade {
  sleeve: Sleeve;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
  sellSent: boolean;
}

const stats = new Map<string, MintStats>();
const open = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let ordersSent = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  // Scale before converting so tiny prices keep precision in a double.
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken) / 1e12;
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      points: [],
      creator: "",
      creatorSold: false,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      peakPrice: 0,
      entries: 0,
      cooldownUntil: 0,
      banned: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const s = statsFor(e.mint, e.slot);
      s.creator = e.creator;
      s.firstSeenSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      const s = statsFor(e.mint, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      s.points.push({
        slot: e.slot,
        price,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : "",
        seller: e.is_buy ? "" : e.user,
      });
      if (price > s.peakPrice) s.peakPrice = price;
      if (!e.is_buy && s.creator && e.user === s.creator) s.creatorSold = true;
      s.lastTradeSlot = e.slot;
      // Keep only the lookback window plus a little history for the anchor.
      const cutoff = e.slot - LOOKBACK_SLOTS - 600;
      while (s.points.length > 2 && s.points[0].slot < cutoff) s.points.shift();
      if (s.points.length > 400) s.points.splice(0, s.points.length - 400);
    } else if (e.event === "CompleteEvent") {
      const s = stats.get(e.mint);
      if (s) s.banned = true;
    }
  }
}

interface Flow {
  momentum: number;
  buyShare: number;
  biggestSellerShare: number;
  recentBuySol: number;
  trades: number;
  buyers: number;
}

function flowOf(s: MintStats, slot: number): Flow {
  const from = slot - LOOKBACK_SLOTS;
  let anchor = 0;
  let buy = 0;
  let sell = 0;
  let trades = 0;
  const bySeller = new Map<string, number>();
  const buyerSet = new Set<string>();
  for (const p of s.points) {
    if (p.slot < from) {
      if (p.price > 0) anchor = p.price;
      continue;
    }
    if (anchor === 0 && p.price > 0) anchor = p.price;
    buy += p.buySol;
    sell += p.sellSol;
    trades++;
    if (p.buyer) buyerSet.add(p.buyer);
    if (p.seller) bySeller.set(p.seller, (bySeller.get(p.seller) ?? 0) + p.sellSol);
  }
  const last = s.points.length ? s.points[s.points.length - 1].price : 0;
  const total = buy + sell;
  let biggest = 0;
  for (const v of bySeller.values()) biggest = Math.max(biggest, v);
  return {
    momentum: anchor > 0 && last > 0 ? last / anchor - 1 : 0,
    buyShare: total > 0 ? buy / total : 0,
    biggestSellerShare: sell > 0 ? biggest / sell : 0,
    recentBuySol: buy,
    trades,
    buyers: buyerSet.size,
  };
}

function relaxation(slot: number): number {
  // 0 = strict, 1 = a bit looser, 2 = qualifier mode. Once the guardrail
  // buffer is banked, never relax again: quality only for the rest of the
  // run, however long the replay window turns out to be.
  if (firstSlot < 0) return 0;
  if (tradedMints.size >= PACE_TARGET_COINS) return 0;
  const elapsed = slot - firstSlot;
  const expected = Math.min(
    PACE_TARGET_COINS,
    Math.floor(elapsed / PACE_SLOTS_PER_COIN),
  );
  const behind = expected - tradedMints.size;
  if (behind >= 5) return 2;
  if (behind >= 2) return 1;
  return 0;
}

function shouldExit(
  mint: string,
  trade: OpenTrade,
  price: number,
  slot: number,
): string | null {
  if (price <= 0) return "dead-price";
  const rules = trade.sleeve === "early" ? EARLY_EXITS : QUIET_EXITS;
  const ret = price / trade.entryPrice - 1;
  if (ret >= rules.takeProfit) return "take-profit";
  if (ret <= rules.stopLoss) return "stop-loss";
  if (trade.peakPrice > trade.entryPrice * (1 + rules.trailArm)) {
    if (price <= trade.peakPrice * (1 - rules.trailGiveback)) return "trailing-stop";
  }
  if (slot - trade.entrySlot >= rules.timeStopSlots) return "time-stop";
  const s = stats.get(mint);
  if (s) {
    if (slot - s.lastTradeSlot >= STALE_SLOTS) return "stale";
    if (s.creatorSold && ret < 0.05) return "creator-sold";
    const f = flowOf(s, slot);
    if (f.trades >= 6 && f.buyShare <= 1 - SELL_PRESSURE_EXIT && ret < 0.1) {
      return "sell-pressure";
    }
  }
  return null;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);

  // Reconcile our book with the harness account: fills may have rejected or
  // failed, and completed/flattened positions disappear on their own.
  for (const [mint, trade] of open) {
    if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) {
      open.delete(mint);
      const s = stats.get(mint);
      if (s) s.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      void trade;
    }
  }
  for (const f of batch.fills) {
    if (f.side === "buy" && f.status === "filled") tradedMints.add(f.mint);
    if (f.side === "sell" && f.status !== "filled") {
      const t = open.get(f.mint);
      if (t) t.sellSent = false; // retry the exit on a later batch
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let trade = open.get(mint);
    if (!trade) {
      // Position we did not record (should not happen): adopt it with the
      // average cost as the entry price so exits still protect it.
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      trade = {
        sleeve: "quiet",
        entrySlot: batch.slot,
        entryPrice: price > 0 ? price : 1,
        peakPrice: price,
        costSol,
        sellSent: false,
      };
      open.set(mint, trade);
    }
    if (price > trade.peakPrice) trade.peakPrice = price;
    if (trade.sellSent || hasPendingSell(state, mint)) continue;
    const reason = shouldExit(mint, trade, price, batch.slot);
    if (reason) {
      trade.sellSent = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }

  // ---- entries ----
  const relax = relaxation(batch.slot);
  const committed = state.committedPositionCount();
  const room = state.hello.caps.max_open_positions - committed;
  if (room <= 0 || orders.length >= maxOrders) return orders;

  const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  const spendable = freeCash - CASH_FLOOR_SOL;
  if (spendable < MIN_TICKET_SOL) return orders;

  // Candidates: only mints that traded in this batch (fresh information,
  // bounded work per batch no matter how large the universe grows).
  const seen = new Set<string>();
  interface Candidate { mint: string; sleeve: Sleeve; score: number; ticket: number }
  const candidates: Candidate[] = [];
  let earlyOpen = 0;
  for (const t of open.values()) if (t.sleeve === "early") earlyOpen++;

  for (const e of batch.events) {
    if (e.event !== "TradeEvent" || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const mint = e.mint;
    if (state.positions.has(mint) || open.has(mint)) continue;
    if (hasPendingBuy(state, mint)) continue;
    const curve = state.curves.get(mint);
    const s = stats.get(mint);
    if (!curve || !s || curve.complete || s.banned) continue;
    if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (batch.slot < s.cooldownUntil) continue;
    if (s.creatorSold) continue;
    if (batch.slot - s.lastTradeSlot > FRESH_SLOTS) continue;

    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const f = flowOf(s, batch.slot);
    if (f.biggestSellerShare > MAX_SELL_SHARE_SINGLE && f.trades >= 8) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const fromPeak = s.peakPrice > 0 && price > 0 ? price / s.peakPrice - 1 : 0;
    const age = curve.created_slot === null ? null : batch.slot - curve.created_slot;

    // Classify into a sleeve. Relaxation (guardrail pacing) widens both
    // filters a little and shrinks the ticket; it never removes the
    // creator-sold / dominant-seller / freshness protections above.
    let sleeve: Sleeve | null = null;
    let score = 0;
    const earlyOk =
      age !== null && age <= EARLY_MAX_AGE &&
      realSol >= EARLY_MIN_REAL && realSol <= EARLY_MAX_REAL &&
      f.buyShare >= EARLY_MIN_BUY_SHARE - relax * 0.04 &&
      f.buyers >= EARLY_MIN_BUYERS - relax &&
      f.momentum <= EARLY_MAX_MOMENTUM && f.momentum >= -0.05;
    const quietOk =
      realSol >= QUIET_MIN_REAL - relax * 2 && realSol <= QUIET_MAX_REAL &&
      f.momentum >= QUIET_MIN_MOMENTUM - relax * 0.02 &&
      f.momentum <= QUIET_MAX_MOMENTUM + relax * 0.04 &&
      f.buyShare >= QUIET_MIN_BUY_SHARE - relax * 0.02 &&
      f.buyShare <= QUIET_MAX_BUY_SHARE + relax * 0.03 &&
      f.buyers >= QUIET_MIN_BUYERS - relax &&
      f.trades >= QUIET_MIN_RECENT_TRADES &&
      fromPeak >= QUIET_MAX_FROM_PEAK;
    if (quietOk) {
      sleeve = "quiet";
      // Prefer the middle of the quiet band: gentle drift, broad buyers,
      // real liquidity, price still near its peak (not a falling knife).
      score =
        2 - Math.abs(f.momentum - 0.05) * 4 - Math.abs(f.buyShare - 0.64) * 2 +
        Math.min(f.buyers, 30) / 50 + Math.min(realSol, 40) / 100 + fromPeak;
    } else if (earlyOk && relax >= 1 && earlyOpen < MAX_EARLY_OPEN) {
      // Early coins are guardrail fuel, not the profit engine: only take
      // them when pacing says we need distinct coins.
      sleeve = "early";
      score =
        1 + (f.buyShare - 0.78) * 2 + Math.min(f.buyers, 25) / 50 +
        Math.min(realSol, 9) / 30 - Math.max(0, f.momentum - 0.3);
    }
    if (!sleeve) continue;
    if (f.recentBuySol < realSol * 0.03) continue; // flow must be real, not dust

    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    // Quiet trades always carry the full ticket (they are the edge);
    // early/qualifier trades stay tiny (they are the guardrail).
    let ticket = sleeve === "quiet"
      ? QUIET_TICKET_SOL
      : relax === 2 ? QUALIFIER_TICKET_SOL : EARLY_TICKET_SOL;
    ticket = Math.min(ticket, MAX_TICKET_SOL, capSol * 0.98, spendable);
    if (ticket < MIN_TICKET_SOL) continue;
    candidates.push({ mint, sleeve, score, ticket });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let budget = spendable;
  let buysSent = 0;
  for (const c of candidates) {
    if (orders.length >= maxOrders || buysSent >= room) break;
    if (c.sleeve === "early" && earlyOpen >= MAX_EARLY_OPEN) continue;
    const ticket = Math.min(c.ticket, budget);
    if (ticket < MIN_TICKET_SOL) continue;
    const curve = state.curves.get(c.mint);
    if (!curve) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    budget -= ticket;
    buysSent++;
    if (c.sleeve === "early") earlyOpen++;
    const s = statsFor(c.mint, batch.slot);
    s.entries++;
    open.set(c.mint, {
      sleeve: c.sleeve,
      entrySlot: batch.slot,
      entryPrice: price,
      peakPrice: price,
      costSol: ticket,
      sellSent: false,
    });
    ordersSent++;
    orders.push({
      side: "buy",
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(ticket * LAMPORTS)),
      max_slippage_bps: 800,
    });
  }

  pruneStats(batch.slot);
  return orders;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

function pruneStats(slot: number): void {
  // Bound memory on long replays: forget dead mints we neither hold nor
  // recently traded. Deterministic: depends only on slots and positions.
  if (stats.size < 4000) return;
  for (const [mint, s] of stats) {
    if (open.has(mint)) continue;
    if (slot - s.lastTradeSlot > 20000) stats.delete(mint);
    if (stats.size < 3000) break;
  }
}

await runBot({
  onBatch,
  onDone(state) {
    console.error(
      `done: cash=${state.cash} distinct=${tradedMints.size} orders=${ordersSent}`,
    );
  },
});
