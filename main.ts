// Per-symbol dip-buying strategy for agent-fun/bars-replay/v1 (1h Solana bars, USDC quote).
// Entry: latest close >=4% under the close 24 bars earlier and still >1% above the 24-bar low,
// stake 5% of equity capped by the per-symbol weight cap and an even cash share.
// Exit: +6% take-profit, -5% stop-loss, or 72 batches held; 12-batch cooldown after each exit.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, BarsState, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const DIP_MULT = 0.96;
const LOW_MULT = 1.01;
const TAKE_PROFIT = 1.06;
const STOP_LOSS = 0.95;
const MAX_HELD = 72;
const COOLDOWN = 12;
const SLIPPAGE_BPS = 100;

interface Sym {
  closes: number[];
  entry: number | null;
  held: number;
  lastExitSeq: number;
}

const syms = new Map<string, Sym>();

function sym(symbol: string): Sym {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], entry: null, held: 0, lastExitSeq: -1 };
    syms.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const b of batch.bars) sym(b.symbol).closes.push(Number(b.c));
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = sym(f.symbol);
      if (f.side === 'buy') s.entry = Number(f.price);
      else {
        s.entry = null;
        s.lastExitSeq = batch.seq;
      }
    }
    for (const s of syms.values()) s.held = 0;
    for (const [symbol, p] of state.positions) if (p.qty > 0n) sym(symbol).held++;

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const n = BigInt(state.hello.symbols.length);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const pos = state.positions.get(symbol);
      const latest = s.closes[s.closes.length - 1]!;
      if (pos !== undefined && pos.qty > 0n) {
        const takeOrStop = s.entry !== null && (latest >= s.entry * TAKE_PROFIT || latest <= s.entry * STOP_LOSS);
        if (takeOrStop || s.held >= MAX_HELD) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
        continue;
      }
      if (s.lastExitSeq >= 0 && batch.seq - s.lastExitSeq < COOLDOWN) continue;
      const len = s.closes.length;
      if (len <= LOOKBACK) continue;
      if (latest > s.closes[len - 1 - LOOKBACK]! * DIP_MULT) continue;
      let low = Infinity;
      for (let i = len - LOOKBACK; i < len; i++) if (s.closes[i]! < low) low = s.closes[i]!;
      if (latest <= low * LOW_MULT) continue;
      let stake = state.equity / 20n;
      const room = state.weightRoom(symbol);
      if (room < stake) stake = room;
      const share = state.cash / n;
      if (share < stake) stake = share;
      if (stake < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: SLIPPAGE_BPS });
    }
    return orders;
  },
});
