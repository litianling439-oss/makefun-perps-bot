// Rally Fade Perp Desk: short-biased crypto perpetuals bot for predicted.gg.
// Runs outside the make.fun sandbox on the entrant's own machine. Every race
// order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Strategy (owner-approved: fade rallies, leverage allowed, paper money only):
// the race is scored by MPPM(gamma=10) over eight UTC daily splits and only
// the top 25 of ~2,800 entrants are paid, so a flat or timid book cannot
// place. The bot holds a net-short basket (BTC/ETH/SOL/HYPE perpetuals,
// ~2.1x gross notional, up to ~2.6x into strength), sizes each leg by the
// last 6h move (short more into a rally, back off into a dump, flip small
// long only after a capitulation move), and brackets every UTC day with a
// high reward-to-risk ratio: lock the day at +15%, stop it at -5% (3:1),
// and only trail once a day has been up +10% and gives back to +5% —
// small gains are left to run, not banked early.
// A hard equity floor flattens everything. Liquidation scores the entry at
// the floor, so gross leverage stays well under the 5x venue cap.
//
// Prices come from Hyperliquid's public API (no key); predicted.gg itself
// sends no market quotes. Orders go to https://api.predicted.gg.
//
// Env: CT_API_KEY (required for trade/flatten/status), RACE_COMMIT8
// (required to trade), BOT_STATE (state file path), GROSS_CAP, DAY_TAKE,
// DAY_STOP. Keys are read from the environment only, never committed.
//
// Usage: node bot.mjs plan|trade|flatten|status

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = process.env.RACE_COMMIT8 ?? '';
const STATE_PATH = process.env.BOT_STATE ?? new URL('../bot-state.json', import.meta.url).pathname;
const GROSS_CAP = Number(process.env.GROSS_CAP ?? 2.6);
const DAY_TAKE = Number(process.env.DAY_TAKE ?? 0.15);
const DAY_STOP = Number(process.env.DAY_STOP ?? -0.05);
const TRAIL_PEAK = Number(process.env.TRAIL_PEAK ?? 0.10);
const TRAIL_LOCK = Number(process.env.TRAIL_LOCK ?? 0.05);
const EQUITY_FLOOR = 78000;
// Venue caps one opening order at 25% of equity; chunk below that.
const ORDER_CAP_FRAC = Number(process.env.ORDER_CAP_FRAC ?? 0.22);

// Base short weight per coin, as a fraction of equity (notional).
const BASKET = [
  { coin: 'BTC', weight: 0.55, qtyDecimals: 5 },
  { coin: 'ETH', weight: 0.65, qtyDecimals: 4 },
  { coin: 'SOL', weight: 0.45, qtyDecimals: 2 },
  { coin: 'HYPE', weight: 0.45, qtyDecimals: 2 },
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
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

// 6h and 24h returns from hourly candles, plus the live mid.
async function market(coin) {
  const now = Date.now();
  const [candles, mids] = await Promise.all([
    hl({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 30 * 3600e3, endTime: now } }),
    hl({ type: 'allMids' }),
  ]);
  const closes = candles.map((c) => Number(c.c)).filter((n) => n > 0);
  const mid = Number(mids[coin]);
  const ret = (bars) => (closes.length > bars ? mid / closes[closes.length - 1 - bars] - 1 : 0);
  return { mid, ret6: ret(6), ret24: ret(24) };
}

// Signed target weight: negative is short. Fade strength, respect dumps.
// Funding is charged hourly: when it is deeply negative, shorts pay to
// hold the position, so trim the leg instead of bleeding for the view.
export function targetWeight(base, ret6, fundingHourly = 0) {
  let w;
  if (ret6 <= -0.05) w = base * 0.35; // capitulation: small long bounce
  else if (ret6 <= -0.03) w = -base * 0.35; // falling knife: mostly stand aside
  else if (ret6 >= 0.015) w = -base * 1.25; // rally to fade: press the short
  else w = -base;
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
    const w = targetWeight(leg.weight, m.ret6, funding.get(leg.coin) ?? 0);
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

// Move one leg toward its target notional, chunked under the order cap.
async function rebalanceLeg(state, leg, equity, heldQty) {
  const targetQty = (leg.weight * equity) / leg.mid;
  let delta = targetQty - heldQty;
  const heldNotional = Math.abs(heldQty * leg.mid);
  const targetNotional = Math.abs(leg.weight * equity);
  if (Math.abs(delta * leg.mid) < 0.08 * equity && heldNotional > 0) return; // drift band
  if (Math.sign(delta) !== Math.sign(targetQty) && heldQty !== 0) {
    // Crossing zero: close first as its own order.
    await placeOrder(state, {
      symbol: symbolOf(leg.coin), side: heldQty > 0 ? 'sell' : 'buy',
      qty: Math.abs(heldQty).toFixed(leg.qtyDecimals),
    });
    delta = targetQty;
  }
  while (Math.abs(delta * leg.mid) > 0.02 * equity) {
    const chunkNotional = Math.min(Math.abs(delta * leg.mid), ORDER_CAP_FRAC * equity);
    const chunkQty = Math.floor((chunkNotional / leg.mid) * 10 ** leg.qtyDecimals) / 10 ** leg.qtyDecimals;
    if (chunkQty <= 0) break;
    await placeOrder(state, {
      symbol: symbolOf(leg.coin), side: delta > 0 ? 'buy' : 'sell',
      qty: chunkQty.toFixed(leg.qtyDecimals),
    });
    delta -= Math.sign(delta) * chunkQty;
  }
}

async function flatten(state, positions) {
  for (const [symbol, qty] of positions) {
    if (qty === 0 || !symbol.endsWith('-PERP.HYPERLIQUID')) continue;
    const leg = BASKET.find((b) => symbolOf(b.coin) === symbol);
    await placeOrder(state, {
      symbol, side: qty > 0 ? 'sell' : 'buy',
      qty: Math.abs(qty).toFixed(leg?.qtyDecimals ?? 4),
    });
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

  const bracketHit = dayRet >= DAY_TAKE || dayRet <= DAY_STOP || (peakRet >= TRAIL_PEAK && dayRet <= TRAIL_LOCK);
  if (equity < EQUITY_FLOOR || bracketHit || state.haltedDay === today) {
    if (bracketHit || equity < EQUITY_FLOOR) state.haltedDay = today;
    saveState(state);
    console.log(equity < EQUITY_FLOOR ? 'equity floor: flatten and halt' : 'daily bracket: flatten and halt for the UTC day');
    await flatten(state, positions);
    return;
  }
  for (const leg of await plan()) {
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
  await flatten(state, positions);
} else if (mode === 'trade') {
  await trade();
} else {
  throw new Error(`unknown mode ${mode}`);
}
