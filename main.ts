// Pump.fun 6h paper replay bot (agent-fun/replay/v2).
// Defensive momentum scalper: follow fresh demand, exit fast on creator
// sells and dumps, tiered small sizing, hard drawdown breaker, and enough
// small round trips to clear the 20-coin guardrail. Fully deterministic:
// no clock, no randomness; decisions depend only on the batch stream.
import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;
const MIN_ROUNDTRIP = 11_000_000; // 0.011 SOL, above the 0.01 guardrail
const MAX_POSITIONS = 5;
const MAX_ORDERS = 10; // harness allows 16 per batch
const WINDOW_SLOTS = 54_000; // ~6h at 0.4s/slot
const STOP_BUY_ELAPSED = 47_000;
const FLATTEN_ELAPSED = 51_500;

type Coin = {
  mint: string;
  creator: string;
  bornSlot: number;
  lastSlot: number;
  price: number; // lamports per token unit (virtual reserves ratio)
  firstPrice: number;
  peakPrice: number;
  realReserve: number; // lamports of real SOL in the curve
  buyVol: number; // decayed lamports
  sellVol: number;
  buyers: Set<string>;
  trades: number;
  creatorSold: boolean;
  complete: boolean;
  lastBuySlot: number;
  dumpSlot: number;
};

type PosMeta = {
  entrySlot: number;
  peakPrice: number;
  partialTaken: boolean;
  filler: boolean;
};

const coins = new Map<string, Coin>();
const posMeta = new Map<string, PosMeta>();
const pendingBuy = new Map<string, number>(); // mint -> decided slot
const pendingSell = new Map<string, number>();
const roundTripped = new Set<string>();
const boughtEver = new Set<string>();
let cash = 10 * LAMPORTS;
let firstSlot = -1;
let orderSeq = 0;
let equityPeak = 10 * LAMPORTS;
let breakerTripped = false;

function decay(c: Coin, slot: number) {
  const dt = Math.max(0, slot - c.lastSlot);
  if (dt > 0) {
    const f = Math.pow(0.5, dt / 120); // ~48s half-life for flow
    c.buyVol *= f;
    c.sellVol *= f;
  }
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: "", bornSlot: slot, lastSlot: slot, price: 0,
      firstPrice: 0, peakPrice: 0, realReserve: 0, buyVol: 0, sellVol: 0,
      buyers: new Set(), trades: 0, creatorSold: false, complete: false,
      lastBuySlot: -1, dumpSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function onEvent(ev: any, slot: number) {
  if (ev.event === "CreateEvent") {
    const c = getCoin(ev.mint, slot);
    c.creator = ev.creator || ev.user || "";
    c.bornSlot = ev.slot ?? slot;
    const vt = Number(ev.virtual_token_reserves), vq = Number(ev.virtual_quote_reserves);
    if (vt > 0 && vq > 0) {
      c.price = vq / vt;
      if (!c.firstPrice) c.firstPrice = c.price;
      c.peakPrice = Math.max(c.peakPrice, c.price);
    }
    return;
  }
  if (ev.event === "CompleteEvent") {
    const c = getCoin(ev.mint, slot);
    c.complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const c = getCoin(ev.mint, slot);
  decay(c, ev.slot ?? slot);
  c.lastSlot = ev.slot ?? slot;
  if (ev.creator) c.creator = ev.creator;
  const vt = Number(ev.virtual_token_reserves), vq = Number(ev.virtual_quote_reserves);
  if (vt > 0 && vq > 0) {
    c.price = vq / vt;
    if (!c.firstPrice) c.firstPrice = c.price;
    c.peakPrice = Math.max(c.peakPrice, c.price);
  }
  c.realReserve = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? c.realReserve);
  const sol = Number(ev.sol_amount ?? ev.quote_amount ?? 0);
  c.trades++;
  if (ev.is_buy) {
    c.buyVol += sol;
    c.lastBuySlot = c.lastSlot;
    if (c.buyers.size < 400) c.buyers.add(ev.user);
  } else {
    c.sellVol += sol;
    if (c.creator && ev.user === c.creator) c.creatorSold = true;
    if (sol > 0.35 * Math.max(1, c.realReserve) && sol > 0.2 * LAMPORTS) c.dumpSlot = c.lastSlot;
  }
}

type Order = Record<string, unknown>;
function buyOrder(mint: string, lamports: number): Order {
  return {
    side: "buy", client_id: `b${++orderSeq}`, mint,
    quote_lamports: String(Math.floor(lamports)), max_slippage_bps: 2000,
  };
}
function sellOrder(mint: string, tokenAmount: bigint): Order {
  return {
    side: "sell", client_id: `s${++orderSeq}`, mint,
    token_amount: tokenAmount.toString(), max_slippage_bps: 10000,
  };
}

function score(c: Coin, slot: number): number {
  if (c.price <= 0 || c.complete || c.creatorSold) return -1;
  const age = slot - c.bornSlot;
  if (age < 3 || age > 3000) return -1; // skip instant snipes and stale coins
  if (c.trades < 12 || c.buyers.size < 10) return -1;
  if (c.realReserve < 8 * LAMPORTS) return -1; // curve too thin to exit
  const flow = c.buyVol + c.sellVol;
  if (flow < 1.5 * LAMPORTS) return -1;
  const buyShare = c.buyVol / flow;
  if (buyShare < 0.75) return -1;
  const mom = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
  if (mom < 1.4 || mom > 3.0) return -1; // moving, not already vertical
  if (slot - c.dumpSlot < 200 && c.dumpSlot >= 0) return -1;
  if (c.peakPrice > 0 && c.price < c.peakPrice * 0.82) return -1; // not a falling knife
  const fresh = Math.max(0, 1 - age / 3000);
  return buyShare * 2 + Math.min(2, Math.log10(flow / LAMPORTS + 1) * 2)
    + Math.min(1.5, (mom - 1)) + fresh + Math.min(1, c.buyers.size / 40);
}

function decide(msg: any): Order[] {
  const slot: number = msg.slot ?? 0;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  for (const ev of msg.events ?? []) onEvent(ev, slot);
  for (const m of msg.marks ?? []) {
    const c = getCoin(m.mint, slot);
    const vt = Number(m.virtual_token_reserves), vq = Number(m.virtual_quote_reserves);
    if (vt > 0 && vq > 0) {
      c.price = vq / vt;
      c.peakPrice = Math.max(c.peakPrice, c.price);
    }
    c.realReserve = Number(m.real_quote_reserves ?? c.realReserve);
  }
  for (const f of msg.fills ?? []) {
    if (f.side === "buy") pendingBuy.delete(f.mint);
    else {
      pendingSell.delete(f.mint);
      if (f.status === "filled") roundTripped.add(f.mint);
    }
    if (f.side === "buy" && f.status === "filled") boughtEver.add(f.mint);
  }
  // expire stale pendings (latency is 2 slots; 40 is generous)
  for (const [m, s] of pendingBuy) if (slot - s > 40) pendingBuy.delete(m);
  for (const [m, s] of pendingSell) if (slot - s > 40) pendingSell.delete(m);

  const positions: any[] = msg.account?.positions ?? [];
  cash = Number(msg.account?.cash_lamports ?? cash);
  const held = new Map<string, { tokens: bigint; cost: number }>();
  let equity = cash;
  for (const p of positions) {
    const tokens = BigInt(p.token_amount);
    held.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
    const c = coins.get(p.mint);
    equity += c && c.price > 0 ? Number(tokens) * c.price : Number(p.cost_lamports);
    if (!posMeta.has(p.mint)) {
      posMeta.set(p.mint, { entrySlot: slot, peakPrice: c?.price ?? 0, partialTaken: false, filler: false });
    }
  }
  for (const m of [...posMeta.keys()]) if (!held.has(m)) posMeta.delete(m);
  equityPeak = Math.max(equityPeak, equity);
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  if (drawdown > 0.32) breakerTripped = true; // stay well inside the 50% cap

  const orders: Order[] = [];
  const flatten = elapsed > FLATTEN_ELAPSED || drawdown > 0.42;

  // ---- exits first ----
  for (const [mint, pos] of held) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingSell.has(mint) || pos.tokens <= 0n) continue;
    const c = coins.get(mint);
    const meta = posMeta.get(mint)!;
    const price = c?.price ?? 0;
    if (price > 0) meta.peakPrice = Math.max(meta.peakPrice, price);
    const value = price > 0 ? Number(pos.tokens) * price : pos.cost;
    const pnl = pos.cost > 0 ? value / pos.cost - 1 : 0;
    const heldSlots = slot - meta.entrySlot;
    let sellFrac = 0;
    if (flatten || c?.complete || c?.creatorSold) sellFrac = 1;
    else if (c && c.dumpSlot >= 0 && slot - c.dumpSlot < 30) sellFrac = 1;
    else if (pnl <= -0.20) sellFrac = 1; // stop-loss
    else if (pnl >= 2.0) sellFrac = 1; // take the win
    else if (pnl >= 0.8 && !meta.partialTaken) sellFrac = 0.5;
    else if (meta.peakPrice > 0 && price > 0 && pnl > 0.4 && price < meta.peakPrice * 0.72) sellFrac = 1; // trailing
    else if (meta.filler && heldSlots > 300) sellFrac = 1;
    else if (heldSlots > 2500 && pnl < 0.15) sellFrac = 1; // time stop
    else if (c && c.sellVol > c.buyVol * 1.6 && c.sellVol > 0.5 * LAMPORTS && pnl < 0.1) sellFrac = 1;
    if (sellFrac > 0) {
      const amt = sellFrac >= 1 ? pos.tokens : pos.tokens / 2n;
      if (amt > 0n) {
        orders.push(sellOrder(mint, amt));
        pendingSell.set(mint, slot);
        if (sellFrac < 1) meta.partialTaken = true;
      }
    }
  }

  // ---- entries ----
  const openCount = held.size + pendingBuy.size;
  const mayBuy = !breakerTripped && !flatten && elapsed < STOP_BUY_ELAPSED
    && openCount < MAX_POSITIONS && cash > 0.05 * LAMPORTS;
  if (mayBuy) {
    const needFillers = roundTripped.size + held.size < 24 && elapsed > WINDOW_SLOTS * 0.35;
    const ranked = [...coins.values()]
      .map((c) => ({ c, s: score(c, slot) }))
      .filter((x) => x.s > 0 && !held.has(x.c.mint) && !pendingBuy.has(x.c.mint) && !roundTripped.has(x.c.mint))
      .sort((a, b) => b.s - a.s || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c, s } of ranked) {
      if (orders.length >= MAX_ORDERS) break;
      if (held.size + pendingBuy.size >= MAX_POSITIONS) break;
      const tier = s > 4.2 ? 0.12 : s > 3.4 ? 0.08 : s > 2.6 ? 0.05 : 0.03;
      let size = Math.min(tier * LAMPORTS, cash * 0.04, c.realReserve * 0.009);
      if (size < MIN_ROUNDTRIP) continue;
      orders.push(buyOrder(c.mint, size));
      pendingBuy.set(c.mint, slot);
      cash -= size;
      posMeta.set(c.mint, { entrySlot: slot, peakPrice: c.price, partialTaken: false, filler: false });
    }
    // guardrail filler: tiny stakes on any live, non-dumping curve
    if (needFillers && held.size + pendingBuy.size < MAX_POSITIONS && orders.length < MAX_ORDERS) {
      const cands = [...coins.values()]
        .filter((c) => !held.has(c.mint) && !pendingBuy.has(c.mint) && !roundTripped.has(c.mint)
          && !c.complete && !c.creatorSold && c.price > 0
          && c.realReserve > 3 * LAMPORTS && slot - c.lastSlot < 300
          && c.buyVol >= c.sellVol)
        .sort((a, b) => b.buyVol - a.buyVol || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (held.size + pendingBuy.size >= MAX_POSITIONS || orders.length >= MAX_ORDERS) break;
        const size = Math.min(0.015 * LAMPORTS, c.realReserve * 0.009, cash * 0.05);
        if (size < MIN_ROUNDTRIP) continue;
        orders.push(buyOrder(c.mint, size));
        pendingBuy.set(c.mint, slot);
        cash -= size;
        posMeta.set(c.mint, { entrySlot: slot, peakPrice: c.price, partialTaken: false, filler: true });
        break; // one filler per batch, spread the round trips out
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg: any;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.type === "hello") {
    cash = Number(msg.capital?.lamports ?? cash);
    equityPeak = cash;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
