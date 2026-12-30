// Rally Fade Perp Desk: short-biased crypto perpetuals bot for predicted.gg.
// Runs outside the make.fun sandbox on the entrant's own machine. Every race
// order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Strategy (owner-directed; final revision 2026-12-29 evening: back to
// fading rallies with leverage raised ~1.4x at the owner's request —
// fading rallies — the owner prefers shorting strength over buying dips,
// and a range-waiting book was sitting flat while the race clock ran):
//   - Net-short basket of BTC/ETH/SOL/HYPE perpetuals, ~2.9x gross
//     notional, capped at 3.6x (venue cap 5x; one liquidation scores the
//     entry at the floor, so leverage stays well under the cap).
//   - Each leg is sized by its last 6h move: rally > +1.5% presses the
//     short to 1.25x base weight, a dump past -3% backs off to 0.35x, and
//     only a capitulation move past -5% flips the leg small long.
//   - Volume-ratio sizing (2026-12-30, from the owner's indicator
//     research): volume scores the price signal, it does not gate it.
//     A leg trading at >=1.5x its 20h average volume is pressed 1.2x;
//     a blow-off top (volume ratio >=2.5 with 1h RSI >=70) is pressed
//     1.35x — high-volume euphoria is fuel for shorts, not a filter;
//     quiet legs (<0.8x) are trimmed to 0.85x. Gross cap still binds.
//   - Signal-end shorting (2026-12-31, owner framework): do not press
//     into a breakout that is holding — price above the 1h MA25 with
//     1h RSI >=70 and still above the 15m MA7 caps the leg at half
//     base weight. Shorts press only once the move ends: RSI still
//     hot (>=65) but price back below the 15m MA7 is a rejection,
//     pressed 1.25x. Breakdowns keep the dump rules below.
//   - Funding trims: deeply negative funding means shorts pay to hold,
//     so the leg is cut; deeply positive funding pays shorts to wait,
//     so it is pressed slightly.
//   - Every UTC day is bracketed with a 3:1 reward-to-risk ratio: lock
//     the day at +15%, stop it at -5%, and trail only after a day has
//     been up +10% and gives back to +5% — small gains are left to run,
//     not banked early. A hard equity floor flattens everything.
//
// Prices come from Hyperliquid's public API (no key); predicted.gg itself
// sends no market quotes. Orders go to https://api.predicted.gg. The
// venue allows 30 orders per 10 minutes per bot and caps one opening
// order at 25% of equity, so orders are chunked and paced through the
// rate limit instead of aborting the tick.
//
// Env: CT_API_KEY (required for trade/flatten/status), RACE_COMMIT8
// (required to trade), BOT_STATE (state file path), GROSS_CAP, DAY_TAKE,
// DAY_STOP, TRAIL_PEAK, TRAIL_LOCK, ORDER_CAP_FRAC. Keys are read from
// the environment only, never committed.
//
// Usage: node bot.mjs plan|trade|flatten|status

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = process.env.RACE_COMMIT8 ?? '';
const STATE_PATH = process.env.BOT_STATE ?? new URL('../bot-state.json', import.meta.url).pathname;
const GROSS_CAP = Number(process.env.GROSS_CAP ?? 3.6);
const DAY_TAKE = Number(process.env.DAY_TAKE ?? 0.15);
const DAY_STOP = Number(process.env.DAY_STOP ?? -0.05);
const TRAIL_PEAK = Number(process.env.TRAIL_PEAK ?? 0.10);
const TRAIL_LOCK = Number(process.env.TRAIL_LOCK ?? 0.05);
const EQUITY_FLOOR = 78000;
const ORDER_CAP_FRAC = Number(process.env.ORDER_CAP_FRAC ?? 0.05);

// Base short weight per coin, as a fraction of equity (notional).
const BASKET = [
  { coin: 'BTC', weight: 0.77, qtyDecimals: 5 },
  { coin: 'ETH', weight: 0.91, qtyDecimals: 4 },
  { coin: 'SOL', weight: 0.63, qtyDecimals: 2 },
  { coin: 'HYPE', weight: 0.63, qtyDecimals: 2 },
];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;

function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { counter: 0, day: null, dayAnchor: null, dayPeak: null, haltedDay: null };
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
  // Public endpoint rate-limits by IP; back off and retry instead of
  // failing the whole tick on a transient 429.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt >= 5) throw new Error(`Hyperliquid HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, (attempt + 1) * 15_000));
  }
}

// 6h and 24h returns from hourly candles, plus the live mid.
async function market(coin) {
  const now = Date.now();
  const [candles, candles15, mids] = await Promise.all([
    hl({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 30 * 3600e3, endTime: now } }),
    hl({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: now - 8 * 3600e3, endTime: now } }),
    hl({ type: 'allMids' }),
  ]);
  const closes = candles.map((c) => Number(c.c)).filter((n) => n > 0);
  const vols = candles.map((c) => Number(c.v)).filter((n) => n >= 0);
  const mid = Number(mids[coin]);
  const ret = (bars) => (closes.length > bars ? mid / closes[closes.length - 1 - bars] - 1 : 0);
  // Volume ratio: latest complete hour vs the prior 20h average.
  let volRatio = 1;
  if (vols.length > 21) {
    const avg = vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    if (avg > 0) volRatio = vols[vols.length - 2] / avg;
  }
  // 1h RSI(14), simple-average variant; 50 when data is thin.
  let rsi = 50;
  if (closes.length > 15) {
    let gain = 0, loss = 0;
    for (let i = closes.length - 14; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) gain += d; else loss -= d;
    }
    rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  const ma = (arr, n) => (arr.length ? arr.slice(-n).reduce((a, b) => a + b, 0) / Math.min(n, arr.length) : 0);
  const closes15 = candles15.map((c) => Number(c.c)).filter((n) => n > 0);
  return {
    mid, ret6: ret(6), ret24: ret(24), volRatio, rsi,
    ma25: ma(closes, 25), ma7_15: ma(closes15, 7),
  };
}

// Signed target weight: negative is short. Fade strength, respect dumps.
export function targetWeight(base, ret6, fundingHourly = 0, volRatio = 1, rsi = 50, mid = 0, ma25 = 0, ma7_15 = 0) {
  let w;
  if (ret6 <= -0.05) w = base * 0.35; // capitulation: small long bounce
  else if (ret6 <= -0.03) w = -base * 0.35; // falling knife: mostly stand aside
  else if (mid > 0 && ma25 > 0 && ma7_15 > 0 && mid > ma25 && rsi >= 70 && mid >= ma7_15) {
    w = -base * 0.5; // breakout holding: signal not ended, stand down
  } else if (mid > 0 && ma7_15 > 0 && rsi >= 65 && mid < ma7_15) {
    w = -base * 1.25; // rejection confirmed: the move ended, press
  } else if (ret6 >= 0.015) w = -base * 1.25; // rally to fade: press the short
  else w = -base;
  // Volume-ratio sizing on short legs only: heavy volume confirms the
  // fade, a blow-off top (vol >=2.5x, RSI >=70) presses hardest, and
  // a quiet tape trims the leg instead of blocking it.
  if (w < 0) {
    if (volRatio >= 2.5 && rsi >= 70) w *= 1.35;
    else if (volRatio >= 1.5) w *= 1.2;
    else if (volRatio < 0.8) w *= 0.85;
  }
  if (w < 0 && fundingHourly < -0.0002) w *= 0.6; // shorts paying >~0.02%/h
  if (w < 0 && fundingHourly > 0.0002) w *= 1.1; // shorts being paid to wait
  return w;
}

async function fundingRates() {
  try {
    const rows = await hl({ type: 'predictedFundings' });
    const out = new Map();
    for (const [coin, venues] of rows) {
      const hlVenue = venues.find(([venue]) => venue === 'HlPerp');
      if (hlVenue) out.set(coin, Number(hlVenue[1].fundingRate));
    }
    return out;
  } catch {
    return new Map(); // funding is a trim signal only; never block trading
  }
}

async function plan() {
  const rows = [];
  let gross = 0;
  const funding = await fundingRates();
  for (const leg of BASKET) {
    const m = await market(leg.coin);
    const w = targetWeight(leg.weight, m.ret6, funding.get(leg.coin) ?? 0, m.volRatio, m.rsi, m.mid, m.ma25, m.ma7_15);
    gross += Math.abs(w);
    rows.push({ ...leg, ...m, weight: w });
  }
  if (gross > GROSS_CAP) for (const r of rows) r.weight *= GROSS_CAP / gross;
  return rows;
}

async function accountAndPositions() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));
  return { equity: Number(account.equity), cash: Number(account.cash), positions };
}

async function placeOrder(state, { symbol, side, qty }) {
  // Re-read state before numbering: a background order script may share
  // the counter, and duplicate client_order_ids must never be reused.
  const cur = loadState();
  cur.counter = Math.max(cur.counter ?? 0, state.counter ?? 0) + 1;
  Object.assign(state, cur);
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

// Move one leg toward its target notional in chunks, pacing through the
// venue's volume cap and 30-orders-per-10-minutes rate limit.
async function rebalanceLeg(state, leg, equity, heldQty) {
  const targetQty = (leg.weight * equity) / leg.mid;
  let delta = targetQty - heldQty;
  const heldNotional = Math.abs(heldQty * leg.mid);
  if (Math.abs(delta * leg.mid) < 0.08 * equity && heldNotional > 0) return; // drift band
  while (Math.abs(delta * leg.mid) > 0.01 * equity) {
    const chunkNotional = Math.min(Math.abs(delta * leg.mid), ORDER_CAP_FRAC * equity);
    const chunkQty = Math.floor((chunkNotional / leg.mid) * 10 ** leg.qtyDecimals) / 10 ** leg.qtyDecimals;
    if (chunkQty <= 0) break;
    try {
      await placeOrder(state, {
        symbol: symbolOf(leg.coin), side: delta > 0 ? 'buy' : 'sell',
        qty: chunkQty.toFixed(leg.qtyDecimals),
      });
      delta -= Math.sign(delta) * chunkQty;
    } catch (err) {
      const msg = String(err.message);
      if (/volume cap/i.test(msg)) {
        console.log('volume cap: waiting 65s');
        await new Promise((r) => setTimeout(r, 65_000));
      } else if (/rate_limited|429/.test(msg)) {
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
    const leg = rows.find((r) => symbolOf(r.coin) === symbol);
    if (!leg) continue;
    const { equity } = await accountAndPositions();
    await rebalanceLeg(state, { ...leg, weight: 0 }, equity, qty);
  }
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

  const rows = await plan();
  const bracketHit = dayRet >= DAY_TAKE || dayRet <= DAY_STOP || (peakRet >= TRAIL_PEAK && dayRet <= TRAIL_LOCK);
  if (equity < EQUITY_FLOOR || bracketHit || state.haltedDay === today) {
    if (bracketHit || equity < EQUITY_FLOOR) state.haltedDay = today;
    saveState(state);
    console.log(equity < EQUITY_FLOOR ? 'equity floor: flatten and halt' : 'daily bracket: flatten and halt for the UTC day');
    await flatten(state, positions, rows);
    return;
  }
  for (const leg of rows) {
    console.log(`${leg.coin} mid=${leg.mid} ret6=${(leg.ret6 * 100).toFixed(2)}% ret24=${(leg.ret24 * 100).toFixed(2)}% targetWeight=${leg.weight.toFixed(3)}`);
    await rebalanceLeg(state, leg, equity, positions.get(symbolOf(leg.coin)) ?? 0);
  }
  const after = await accountAndPositions();
  console.log(`after: equity=${after.equity.toFixed(2)} positions=${JSON.stringify([...after.positions])}`);
}

const mode = process.argv[2] ?? 'plan';
if (mode === 'plan') {
  for (const leg of await plan()) {
    console.log(`${leg.coin} mid=${leg.mid} ret6=${(leg.ret6 * 100).toFixed(2)}% ret24=${(leg.ret24 * 100).toFixed(2)}% targetWeight=${leg.weight.toFixed(3)}`);
  }
} else if (mode === 'status') {
  const { equity, cash, positions } = await accountAndPositions();
  console.log(`equity=${equity} cash=${cash} positions=${JSON.stringify([...positions])}`);
} else if (mode === 'flatten') {
  const state = loadState();
  const { positions } = await accountAndPositions();
  await flatten(state, positions, await plan());
} else if (mode === 'trade') {
  await trade();
} else {
  throw new Error(`unknown mode ${mode}`);
}
