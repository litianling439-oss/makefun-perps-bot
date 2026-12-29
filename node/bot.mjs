// Rally Fade Perp Desk: range-trading crypto perpetuals bot for predicted.gg.
// Runs outside the make.fun sandbox on the entrant's own machine. Every race
// order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Strategy (owner-directed, revised 2026-12-29: the market is ranging, so
// eat the range instead of holding a hedged basket):
//   - Low long, high short, never hedged: at most ONE position at a time,
//     in whichever of BTC/ETH/SOL/HYPE sits closest to its 24h range edge.
//   - Only open at the edges: price in the bottom 15% of its 24h range
//     opens a long, in the top 15% opens a short. Mid-range ("halfway up
//     the mountain") the bot stays flat and waits — no chasing.
//   - The range must be wide enough to be worth eating (>= 1.5% over 24h).
//   - Exit when price reaches the range middle (bank the swing), or when
//     it breaks out beyond the entry edge by 40% of the range width
//     (the range thesis is wrong; stop out instead of holding a breakout).
//     Entering at the edge with a stop just outside it and a target at the
//     middle/opposite side keeps reward-to-risk high: small losses, swings
//     are left to run to the middle rather than banked early.
//   - Size is ~2x equity in the single name (venue cap 5x; one liquidation
//     scores the entry at the floor, so leverage stays well under the cap).
//   - Every UTC day is bracketed: lock the day at +15%, stop it at -5%
//     (3:1), trail a day that was up +10% and gives back to +5%. A hard
//     equity floor flattens everything.
//
// Prices and 24h ranges come from Hyperliquid's public API (no key);
// predicted.gg itself sends no market quotes. Orders go to
// https://api.predicted.gg.
//
// Env: CT_API_KEY (required for trade/flatten/status), RACE_COMMIT8
// (required to trade), BOT_STATE (state file path), SIZE_X, EDGE_FRAC,
// MIN_RANGE, DAY_TAKE, DAY_STOP, TRAIL_PEAK, TRAIL_LOCK, ORDER_CAP_FRAC.
// Keys are read from the environment only, never committed.
//
// Usage: node bot.mjs plan|trade|flatten|status

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = process.env.RACE_COMMIT8 ?? '';
const STATE_PATH = process.env.BOT_STATE ?? new URL('../bot-state.json', import.meta.url).pathname;
const SIZE_X = Number(process.env.SIZE_X ?? 2.0);
const EDGE_FRAC = Number(process.env.EDGE_FRAC ?? 0.15);
const MIN_RANGE = Number(process.env.MIN_RANGE ?? 0.015);
const DAY_TAKE = Number(process.env.DAY_TAKE ?? 0.15);
const DAY_STOP = Number(process.env.DAY_STOP ?? -0.05);
const TRAIL_PEAK = Number(process.env.TRAIL_PEAK ?? 0.10);
const TRAIL_LOCK = Number(process.env.TRAIL_LOCK ?? 0.05);
const EQUITY_FLOOR = 78000;
// Venue caps one opening order at 25% of equity; chunk well below that so
// entries and exits walk in gradually instead of one market sweep.
const ORDER_CAP_FRAC = Number(process.env.ORDER_CAP_FRAC ?? 0.05);

const COINS = [
  { coin: 'BTC', qtyDecimals: 5 },
  { coin: 'ETH', qtyDecimals: 4 },
  { coin: 'SOL', qtyDecimals: 2 },
  { coin: 'HYPE', qtyDecimals: 2 },
];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
const coinOf = (symbol) => symbol.replace('-PERP.HYPERLIQUID', '');

function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { counter: 0, day: null, dayAnchor: null, dayPeak: null, haltedDay: null, openTrade: null };
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function hl(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

// 24h range from hourly candles plus the live mid. `pos` is where the mid
// sits inside the range: 0 = at the low, 1 = at the high.
async function rangeOf(coin) {
  const now = Date.now();
  const [candles, mids] = await Promise.all([
    hl({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 24 * 3600e3, endTime: now } }),
    hl({ type: 'allMids' }),
  ]);
  const hi = Math.max(...candles.map((c) => Number(c.h)));
  const lo = Math.min(...candles.map((c) => Number(c.l)));
  const mid = Number(mids[coin]);
  return { coin, mid, lo, hi, width: hi / lo - 1, pos: (mid - lo) / (hi - lo) };
}

async function scan() {
  const rows = [];
  for (const c of COINS) rows.push({ ...c, ...(await rangeOf(c.coin)) });
  return rows;
}

// The single best edge signal, or null when everything is mid-range.
// Longs want the lowest pos, shorts the highest; take whichever is more
// extreme. No hedge book: one name, one direction.
export function pickSignal(rows) {
  const usable = rows.filter((r) => r.width >= MIN_RANGE);
  const longs = usable.filter((r) => r.pos <= EDGE_FRAC).sort((a, b) => a.pos - b.pos);
  const shorts = usable.filter((r) => r.pos >= 1 - EDGE_FRAC).sort((a, b) => b.pos - a.pos);
  const long = longs[0] ? { ...longs[0], side: 1, extremity: EDGE_FRAC - longs[0].pos } : null;
  const short = shorts[0] ? { ...shorts[0], side: -1, extremity: shorts[0].pos - (1 - EDGE_FRAC) } : null;
  if (long && short) return long.extremity >= short.extremity ? long : short;
  return long ?? short;
}

// Exit rules against the range captured at entry, so a rolling 24h window
// cannot quietly move the goalposts mid-trade.
export function exitReason(trade, mid) {
  const { side, lo, hi } = trade;
  const width = hi - lo;
  const pos = (mid - lo) / width;
  if (side > 0) {
    if (pos >= 0.5) return 'reached range middle: bank the swing';
    if (mid < lo - 0.4 * width) return 'broke below the range: stop out';
  } else {
    if (pos <= 0.5) return 'reached range middle: bank the swing';
    if (mid > hi + 0.4 * width) return 'broke above the range: stop out';
  }
  return null;
}

async function accountAndPositions() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));
  return { equity: Number(account.equity), cash: Number(account.cash), positions };
}

async function placeOrder(state, { symbol, side, qty }) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  saveState(state);
  const doc = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId, symbol, asset_class: 'crypto',
      side, qty: String(qty), type: 'market', time_in_force: 'gtc',
    }),
  });
  const o = doc.order ?? doc;
  console.log(`${side} ${qty} ${symbol} id=${clientOrderId} status=${o.status} filled=${o.filled_qty ?? '?'}`);
  return o;
}

// Move one coin to a target signed notional in small chunks, retrying
// through the venue's per-minute volume cap instead of aborting the tick.
async function moveTo(state, row, equity, heldQty, targetNotional) {
  const targetQty = targetNotional / row.mid;
  let delta = targetQty - heldQty;
  while (Math.abs(delta * row.mid) > 0.005 * equity) {
    const chunkNotional = Math.min(Math.abs(delta * row.mid), ORDER_CAP_FRAC * equity);
    const chunkQty = Math.floor((chunkNotional / row.mid) * 10 ** row.qtyDecimals) / 10 ** row.qtyDecimals;
    if (chunkQty <= 0) break;
    try {
      await placeOrder(state, {
        symbol: symbolOf(row.coin), side: delta > 0 ? 'buy' : 'sell',
        qty: chunkQty.toFixed(row.qtyDecimals),
      });
      delta -= Math.sign(delta) * chunkQty;
    } catch (err) {
      const msg = String(err.message);
      if (/volume cap/i.test(msg)) {
        console.log('volume cap: waiting 65s');
        await new Promise((r) => setTimeout(r, 65_000));
      } else if (/rate_limited|429/.test(msg)) {
        // Venue allows 30 orders per 10 minutes per bot; pace through it.
        const wait = Number(msg.match(/retry_after_seconds\D+(\d+)/)?.[1] ?? 30) + 2;
        console.log(`order rate limit: waiting ${wait}s`);
        await new Promise((r) => setTimeout(r, wait * 1000));
      } else {
        throw err;
      }
    }
  }
}

async function flatten(state, positions, rows) {
  for (const [symbol, qty] of positions) {
    if (qty === 0 || !symbol.endsWith('-PERP.HYPERLIQUID')) continue;
    const row = rows.find((r) => r.coin === coinOf(symbol));
    if (!row) continue;
    const { equity } = await accountAndPositions();
    await moveTo(state, row, equity, qty, 0);
  }
  state.openTrade = null;
  saveState(state);
}

async function trade() {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be the submitted commit prefix');
  const state = loadState();
  const { equity, positions } = await accountAndPositions();
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today; state.dayAnchor = equity; state.dayPeak = equity;
    if (state.haltedDay !== today) state.haltedDay = null;
  }
  state.dayPeak = Math.max(state.dayPeak ?? equity, equity);
  const dayRet = equity / state.dayAnchor - 1;
  const peakRet = state.dayPeak / state.dayAnchor - 1;
  console.log(`equity=${equity.toFixed(2)} day=${today} dayRet=${(dayRet * 100).toFixed(2)}% peak=${(peakRet * 100).toFixed(2)}%`);
  saveState(state);

  const rows = await scan();
  for (const r of rows) {
    console.log(`${r.coin} mid=${r.mid} range=[${r.lo}, ${r.hi}] width=${(r.width * 100).toFixed(2)}% pos=${(r.pos * 100).toFixed(1)}%`);
  }

  const bracketHit = dayRet >= DAY_TAKE || dayRet <= DAY_STOP || (peakRet >= TRAIL_PEAK && dayRet <= TRAIL_LOCK);
  if (equity < EQUITY_FLOOR || bracketHit || state.haltedDay === today) {
    if (bracketHit || equity < EQUITY_FLOOR) state.haltedDay = today;
    saveState(state);
    console.log(equity < EQUITY_FLOOR ? 'equity floor: flatten and halt' : 'daily bracket: flatten and halt for the UTC day');
    await flatten(state, positions, rows);
    return;
  }

  const held = [...positions].filter(([s, q]) => q !== 0 && s.endsWith('-PERP.HYPERLIQUID'));
  if (held.length > 0) {
    // One position only, never hedged. Manage the open trade; anything
    // extra (legacy basket legs) gets closed back to a single name.
    const [symbol, qty] = held[0];
    const row = rows.find((r) => r.coin === coinOf(symbol));
    for (const [extraSymbol, extraQty] of held.slice(1)) {
      const extraRow = rows.find((r) => r.coin === coinOf(extraSymbol));
      console.log(`closing extra leg ${extraSymbol} (no hedge book)`);
      await moveTo(state, extraRow, equity, extraQty, 0);
    }
    const trade0 = state.openTrade?.coin === row.coin
      ? state.openTrade
      : { coin: row.coin, side: Math.sign(qty), lo: row.lo, hi: row.hi, entryMid: row.mid };
    const reason = exitReason(trade0, row.mid);
    if (reason) {
      console.log(`exit ${row.coin}: ${reason}`);
      await moveTo(state, row, equity, qty, 0);
      state.openTrade = null;
      saveState(state);
    } else {
      console.log(`holding ${qty} ${symbol}; waiting for range middle or breakout stop`);
      state.openTrade = trade0;
      saveState(state);
    }
    return;
  }

  const signal = pickSignal(rows);
  if (!signal) {
    console.log('mid-range everywhere: flat, waiting for an edge');
    return;
  }
  console.log(`edge signal: ${signal.side > 0 ? 'LONG' : 'SHORT'} ${signal.coin} pos=${(signal.pos * 100).toFixed(1)}% size=${SIZE_X}x`);
  state.openTrade = { coin: signal.coin, side: signal.side, lo: signal.lo, hi: signal.hi, entryMid: signal.mid };
  saveState(state);
  await moveTo(state, signal, equity, 0, signal.side * SIZE_X * equity);
  const after = await accountAndPositions();
  console.log(`after: equity=${after.equity.toFixed(2)} positions=${JSON.stringify([...after.positions])}`);
}

const mode = process.argv[2] ?? 'plan';
if (mode === 'plan') {
  const rows = await scan();
  for (const r of rows) {
    console.log(`${r.coin} mid=${r.mid} range=[${r.lo}, ${r.hi}] width=${(r.width * 100).toFixed(2)}% pos=${(r.pos * 100).toFixed(1)}%`);
  }
  const signal = pickSignal(rows);
  console.log(signal ? `signal: ${signal.side > 0 ? 'LONG' : 'SHORT'} ${signal.coin}` : 'signal: none (mid-range, stay flat)');
} else if (mode === 'status') {
  const { equity, cash, positions } = await accountAndPositions();
  console.log(`equity=${equity} cash=${cash} positions=${JSON.stringify([...positions])}`);
} else if (mode === 'flatten') {
  const state = loadState();
  const { positions } = await accountAndPositions();
  await flatten(state, positions, await scan());
} else if (mode === 'trade') {
  await trade();
} else {
  throw new Error(`unknown mode ${mode}`);
}
