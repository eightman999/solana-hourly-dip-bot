// Per-symbol dip-buying strategy for agent-fun/bars-replay/v1 (1h Solana bars, USDC quote).
// Entry: latest close >=4% under the close 24 bars earlier and still >1% above the 24-bar low,
// stake 5% of equity capped by the per-symbol weight cap and an even cash share.
// Exit: +6% take-profit, -5% stop-loss, or 72 batches held; 12-batch cooldown after each exit.
//
// The take-profit and stop-loss compare the latest close against the price the position's buy
// actually filled at, kept from batch.fills, rather than a basis rebuilt from the position's
// cost. state.positions cost_quote_units is total quote spend with the fee included, summed
// over every buy that built the position: cost / qty is in different units than a bar close
// (quote units per raw qty unit, not the price scale the bars use), sits above the real fill
// price by the fee, and averages several entries together when there is more than one. The
// fill price is already the execution price in the bars' price units, so it is the right basis
// for a "% over what we paid" exit.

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

interface SymbolState {
  closeHistory: number[];
  entryFillPrice: number | null;
  batchesHeld: number;
  lastExitBatchSeq: number;
}

const symbolStates = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let s = symbolStates.get(symbol);
  if (s === undefined) {
    s = { closeHistory: [], entryFillPrice: null, batchesHeld: 0, lastExitBatchSeq: -1 };
    symbolStates.set(symbol, s);
  }
  return s;
}

function shouldExit(s: SymbolState, latestClose: number): boolean {
  const takeProfitOrStop =
    s.entryFillPrice !== null && (latestClose >= s.entryFillPrice * TAKE_PROFIT || latestClose <= s.entryFillPrice * STOP_LOSS);
  return takeProfitOrStop || s.batchesHeld >= MAX_HELD;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const b of batch.bars) stateFor(b.symbol).closeHistory.push(Number(b.c));
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = stateFor(f.symbol);
      if (f.side === 'buy') s.entryFillPrice = Number(f.price);
      else {
        s.entryFillPrice = null;
        s.lastExitBatchSeq = batch.seq;
      }
    }
    for (const s of symbolStates.values()) s.batchesHeld = 0;
    for (const [symbol, p] of state.positions) if (p.qty > 0n) stateFor(symbol).batchesHeld++;

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const n = BigInt(state.hello.symbols.length);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const { symbol } of state.hello.symbols) {
      const s = symbolStates.get(symbol);
      if (s === undefined || s.closeHistory.length === 0) continue;
      const pos = state.positions.get(symbol);
      const latest = s.closeHistory[s.closeHistory.length - 1]!;
      if (pos !== undefined && pos.qty > 0n) {
        if (shouldExit(s, latest)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
        continue;
      }
      if (s.lastExitBatchSeq >= 0 && batch.seq - s.lastExitBatchSeq < COOLDOWN) continue;
      const len = s.closeHistory.length;
      if (len <= LOOKBACK) continue;
      if (latest > s.closeHistory[len - 1 - LOOKBACK]! * DIP_MULT) continue;
      let low = Infinity;
      for (let i = len - LOOKBACK; i < len; i++) if (s.closeHistory[i]! < low) low = s.closeHistory[i]!;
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
