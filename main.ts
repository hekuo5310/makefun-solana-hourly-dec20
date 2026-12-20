// Hourly Solana Trading Bot Sprint entry: EMA-regime rotation.
//
// Seven assets, hourly bars, paper money. Each symbol tracks a fast
// (6h) and slow (24h) exponential average plus its last 48 closes.
// Every six bars the bot ranks symbols by trend spread and 24h
// momentum, discounted by volatility, and concentrates into the top
// three uptrending names (24/18/12 percent, under the 25% cap).
// With no uptrend it holds cash, which is how it can beat
// buy-and-hold when the tape falls; protective exits run every bar.
//
// Deterministic: no wall clock, no randomness, no I/O of its own.
// Revised: protective exits checked before rebalancing so a cut
// position is never bought back in the same bar.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 1000;
const REBALANCE_EVERY = 6;
// Top three weights; each stays under the 25% per-symbol cap.
const WEIGHTS = [0.24, 0.18, 0.12];
const FAST_SPAN = 6;
const SLOW_SPAN = 24;

type Track = { fast: number; slow: number; closes: number[] };
const tracks = new Map<string, Track>();
let barsSeen = 0;

function absorb(symbol: string, close: number): void {
  let track = tracks.get(symbol);
  if (!track) {
    track = { fast: close, slow: close, closes: [] };
    tracks.set(symbol, track);
  }
  if (track.closes.length > 0) {
    track.fast += (close - track.fast) * (2 / (FAST_SPAN + 1));
    track.slow += (close - track.slow) * (2 / (SLOW_SPAN + 1));
  }
  track.closes.push(close);
  if (track.closes.length > 48) track.closes.shift();
}

function scoreOf(track: Track): number {
  const closes = track.closes;
  const last = closes[closes.length - 1];
  const dayAgo = closes[Math.max(0, closes.length - 25)];
  const momentum = last / dayAgo - 1;
  const spread = track.fast / track.slow - 1;
  let squared = 0;
  const start = Math.max(1, closes.length - 24);
  for (let i = start; i < closes.length; i++) {
    const step = closes[i] / closes[i - 1] - 1;
    squared += step * step;
  }
  const volatility = Math.sqrt(squared / Math.max(1, closes.length - start));
  return spread * 2.6 + momentum * 0.9 - volatility * 1.8;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) absorb(bar.symbol, Number(bar.c));
    if (state.warmingUp) return [];
    barsSeen += 1;

    const symbols = state.hello.symbols
      .map((entry) => entry.symbol)
      .filter((symbol) => tracks.has(symbol));
    if (symbols.length === 0) return [];

    const equity = Number(state.equity);
    const dust = equity * 0.012;
    const orders: OrderInput[] = [];
    const cut = new Set<string>();

    // Protective exits first, every bar: a 7% loss from cost basis or
    // the fast average crossing below the slow one ends the position.
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      if (!position || position.qty === 0n) continue;
      const heldValue = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      const track = tracks.get(symbol)!;
      if ((cost > 0 && heldValue < cost * 0.93) || track.fast < track.slow * 0.997) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        cut.add(symbol);
      }
    }
    if (barsSeen % REBALANCE_EVERY !== 1) return orders;

    const ranked = symbols
      .filter((symbol) => !cut.has(symbol))
      .map((symbol) => ({ symbol, track: tracks.get(symbol)! }))
      .filter(({ track }) => track.fast > track.slow * 1.003)
      .map(({ symbol, track }) => ({ symbol, score: scoreOf(track) }))
      .filter((entry) => entry.score > 0.003)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const target = new Map<string, number>();
    ranked.slice(0, WEIGHTS.length).forEach((entry, i) => target.set(entry.symbol, WEIGHTS[i]));

    const buys: OrderInput[] = [];
    let cash = Number(state.cash);
    for (const symbol of symbols) {
      if (cut.has(symbol)) continue;
      const position = state.positions.get(symbol);
      const held = position ? Number(state.value(symbol, position.qty)) : 0;
      const delta = (target.get(symbol) ?? 0) * equity - held;
      if (delta < -dust && position && position.qty > 0n) {
        const sellValue = Math.min(held, -delta);
        const qty = sellValue >= held * 0.98
          ? position.qty
          : (position.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(held)));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      } else if (delta > dust && cash > dust) {
        const spend = Math.min(delta, cash * 0.98, Number(state.weightRoom(symbol)));
        if (spend > dust) {
          buys.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cash -= spend;
        }
      }
    }
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
