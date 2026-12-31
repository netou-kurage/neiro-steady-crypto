// Neiro Steady Crypto: live spot bot for predicted-crypto-week-02 (Node 22+, stdlib only).
//
// Objective: MPPM(gamma=10) > 0 with small daily variance. The bot therefore trades
// spot only (long or flat, no leverage, no short), keeps gross exposure low
// (<=12% of equity across BTC/ETH/SOL, <=6% per symbol), sizes down when
// realised volatility is high, enters in tranches, and exits on trend reversal,
// a 3% stop, or a 6% take-profit (half). Every race order is tagged
// mf1.<commit8>.<n>. Prices come from Kraken's public API (no key);
// predicted.gg itself sends no market prices. Paper trading only.
//
// Required env (never commit keys):
//   CT_API_KEY    API key for the bound predicted.gg agent
//   RACE_COMMIT8  First 8 hex chars of the submitted git commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL  default https://api.predicted.gg
//   TRADE_SYMBOLS      default BTC-USD,ETH-USD,SOL-USD
//   POLL_INTERVAL_SEC  default 300
//   MAX_GROSS_FRAC     default 0.12 (hard-capped at 0.20)
//   MAX_SYMBOL_FRAC    default 0.06 (hard-capped at 0.10)
//   MAX_DAILY_LOSS_FRAC default 0.02 (daily-loss guard)
//   BOT_STATE_FILE     default ../bot-state.json (gitignored; seq + last orders)
//   ONCE=1             run a single cycle and exit
//   DRY_RUN=1          print intended orders without sending them

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const KRAKEN_PAIR = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };
const QTY_DECIMALS = 6;

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const ts = () => new Date().toISOString();

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** Mid prices for all symbols in one Kraken ticker call. */
async function fetchPrices(symbols) {
  if (symbols.length === 0) return new Map();
  const query = symbols.map((s) => s.replace('-', '/')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (doc.error?.length || !doc.result) {
    throw new Error(`Kraken ticker: ${(doc.error ?? []).join(', ') || 'no result'}`);
  }
  const out = new Map();
  for (const symbol of symbols) {
    const t = doc.result[symbol.replace('-', '/')] ?? doc.result[KRAKEN_PAIR[symbol]];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (Number.isFinite(ask) && Number.isFinite(bid) && ask > 0 && bid > 0) out.set(symbol, (ask + bid) / 2);
  }
  return out;
}

/** 15-minute closes (oldest first) from Kraken OHLC, for EMA/volatility seeding. */
async function fetchCloses(symbol) {
  const pair = KRAKEN_PAIR[symbol];
  if (!pair) return [];
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=15`);
  if (doc.error?.length || !doc.result) {
    throw new Error(`Kraken OHLC ${symbol}: ${(doc.error ?? []).join(', ') || 'no result'}`);
  }
  const rows = Object.values(doc.result).find((v) => Array.isArray(v)) ?? [];
  const lastCommitted = Number(doc.result.last);
  const closedRows = Number.isFinite(lastCommitted)
    ? rows.filter((r) => Number(r[0]) <= lastCommitted)
    : rows.slice(0, -1);
  return closedRows.map((r) => Number(r[4])).filter((x) => Number.isFinite(x) && x > 0);
}

function ema(values, period) {
  if (values.length === 0) return null;
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

/**
 * Signal from 15m closes: EMA12 vs EMA48 trend, 4h momentum guard, and
 * realised daily volatility for sizing. Returns target equity fraction.
 */
export function targetFraction(closes, maxSymbolFrac) {
  if (closes.length < 60) return { frac: 0, trend: 0, volDaily: 0, reason: 'insufficient history' };
  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const trend = (fast - slow) / slow;
  const mom4h = closes.at(-1) / closes.at(-17) - 1;
  const rets = [];
  for (let i = Math.max(1, closes.length - 96); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  const volDaily = sd * Math.sqrt(96);
  // Volatility targeting: full size only when daily vol is at/below ~2%.
  const volScale = clamp(0.02 / Math.max(volDaily, 0.004), 0.35, 1);
  if (trend > 0.0015 && mom4h > -0.006) {
    const strength = clamp(0.35 + trend * 60, 0.35, 1);
    return { frac: maxSymbolFrac * strength * volScale, trend, volDaily, reason: 'uptrend' };
  }
  if (trend < -0.001) return { frac: 0, trend, volDaily, reason: 'downtrend: flat' };
  return { frac: null, trend, volDaily, reason: 'no trend: hold' }; // null = keep current
}

function floorQty(qty, maxQty = qty) {
  const scale = 10 ** QTY_DECIMALS;
  let units = Math.floor(qty * scale);
  if (units / scale > maxQty) units -= 1;
  return (Math.max(0, units) / scale).toFixed(QTY_DECIMALS);
}

function loadState(path) {
  const defaults = { seq: Math.floor(Date.now() / 1000), lastOrderAt: {}, tpCapQty: {}, orders: 0, fills: 0, dayStartUtc: null, dayStartEquity: null };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return {
      seq: Number.isInteger(raw?.seq) && raw.seq >= 0 ? raw.seq : defaults.seq,
      lastOrderAt: raw?.lastOrderAt && typeof raw.lastOrderAt === 'object' ? raw.lastOrderAt : {},
      tpCapQty: raw?.tpCapQty && typeof raw.tpCapQty === 'object' ? raw.tpCapQty : {},
      orders: Number.isFinite(raw?.orders) ? raw.orders : 0,
      fills: Number.isFinite(raw?.fills) ? raw.fills : 0,
      dayStartUtc: typeof raw?.dayStartUtc === 'string' ? raw.dayStartUtc : null,
      dayStartEquity: Number.isFinite(raw?.dayStartEquity) && raw.dayStartEquity > 0 ? raw.dayStartEquity : null,
    };
  } catch {
    return defaults;
  }
}
function saveState(path, state) {
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, path);
}

async function step(state) {
  const [account, posList, prices] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
    fetchPrices(state.symbols),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  let stateDirty = false;
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (state.persist.dayStartUtc !== todayUtc || !(state.persist.dayStartEquity > 0)) {
    state.persist.dayStartUtc = todayUtc;
    state.persist.dayStartEquity = equity;
    stateDirty = true;
  }
  const dayStartEquity = state.persist.dayStartEquity;
  const dailyPnlFrac = (equity - dayStartEquity) / dayStartEquity;
  const dailyLossTriggered = dailyPnlFrac <= -state.maxDailyLossFrac;
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0').trim(),
        avgCost: Number(p.avg_cost ?? p.average_cost ?? p.cost_basis_per_unit ?? 0),
        marketValue: Number(p.market_value ?? 0),
      },
    ]),
  );

  // Refresh OHLC history at most every 10 minutes per symbol; retry failed symbols on the next tick.
  for (const symbol of state.symbols) {
    if (Date.now() - (state.historyAt.get(symbol) ?? 0) <= 10 * 60 * 1000) continue;
    try {
      const closes = await fetchCloses(symbol);
      if (closes.length > 0) {
        state.history.set(symbol, closes);
        state.historyAt.set(symbol, Date.now());
      }
    } catch (err) {
      console.error(`[${ts()}] ${symbol} history failed: ${err.message}`);
    }
  }

  // First pass: desired targets, then scale to the gross cap.
  const plans = [];
  const clearedTp = [];
  for (const symbol of state.symbols) {
    const price = prices.get(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgCost: 0, marketValue: 0 };
    if (pos.qty <= 0 && state.persist.tpCapQty[symbol] !== undefined) clearedTp.push(symbol);
    if (!price) continue;
    const sig = state.history.has(symbol)
      ? targetFraction(state.history.get(symbol), state.maxSymbolFrac)
      : { frac: null, trend: 0, volDaily: 0, reason: 'history unavailable: hold' };
    let target = sig.frac === null
      ? Math.min(pos.qty * price, equity * state.maxSymbolFrac)
      : equity * sig.frac;
    let reason = sig.reason;
    let tpCap = null;
    if (dailyLossTriggered) {
      target = 0;
      reason = 'daily-loss guard';
      tpCap = null;
    } else if (pos.qty > 0 && pos.avgCost > 0) {
      if (price < pos.avgCost * 0.97) {
        target = 0;
        reason = 'stop-loss -3%';
      } else if (state.persist.tpCapQty[symbol] > 0 || price > pos.avgCost * 1.06) {
        const tpQty = state.persist.tpCapQty[symbol] > 0 ? state.persist.tpCapQty[symbol] : pos.qty * 0.5;
        const tpTarget = tpQty * price;
        if (tpTarget < target) {
          target = tpTarget;
          reason = 'take-profit +6%: half';
          tpCap = tpQty;
        }
      }
    }
    plans.push({ symbol, price, pos, target, reason, tpCap, trend: sig.trend, volDaily: sig.volDaily });
  }
  const unpricedGross = [...positions.entries()]
    .filter(([sym]) => !prices.has(sym))
    .reduce((a, [, pos]) => a + Math.max(0, Number.isFinite(pos.marketValue) && pos.marketValue > 0 ? pos.marketValue : pos.qty * pos.avgCost), 0);
  const grossTarget = plans.reduce((a, p) => a + p.target, 0);
  const grossCap = equity * state.maxGrossFrac;
  const availableGrossCap = Math.max(0, grossCap - unpricedGross);
  if (grossTarget > availableGrossCap && grossTarget > 0) {
    for (const p of plans) p.target *= availableGrossCap / grossTarget;
  }

  let liveGross = unpricedGross + plans.reduce((a, p) => a + p.pos.qty * p.price, 0);
  console.log(
    `[${ts()}] equity=${equity.toFixed(2)} dayStart=${dayStartEquity.toFixed(2)} dailyPnl=${(dailyPnlFrac * 100).toFixed(2)}% gross=${liveGross.toFixed(2)} ` +
      plans.map((p) => `${p.symbol} px=${p.price.toFixed(2)} trend=${(p.trend * 100).toFixed(2)}% vol=${(p.volDaily * 100).toFixed(1)}% target=${p.target.toFixed(0)} (${p.reason})`).join(' | '),
  );

  // Execute sells before buys so freed gross exposure is available within the cap.
  const orderedPlans = [...plans].sort(
    (a, b) => (a.target - a.pos.qty * a.price) - (b.target - b.pos.qty * b.price),
  );
  const minTrade = Math.max(400, equity * 0.004);
  let drySeq = state.persist.seq;
  if (!state.dryRun && clearedTp.length > 0) {
    for (const sym of clearedTp) delete state.persist.tpCapQty[sym];
    stateDirty = true;
  }

  for (const p of orderedPlans) {
    const current = p.pos.qty * p.price;
    const isStop = p.reason.startsWith('stop');
    const isExit = p.target === 0 && p.pos.qty > 0;
    let delta = p.target - current;
    if (isStop) {
      delta = -current;
    } else {
      // Tranche entries/exits: at most 45% of the gap (min $600) per tick,
      // so exposure builds gradually and fills are spread over time.
      const maxStep = Math.max(600, Math.abs(delta) * 0.45);
      delta = clamp(delta, -maxStep, maxStep);
      // Avoid leaving an uncloseable stub below minTrade on a full exit.
      if (isExit && current + delta < minTrade) delta = -current;
    }
    if (delta > 0) delta = Math.min(delta, Math.max(0, grossCap - liveGross));
    if (delta === 0 || (!isExit && Math.abs(delta) < minTrade)) continue;
    const lastAt = state.persist.lastOrderAt[p.symbol] ?? 0;
    if (Date.now() - lastAt < 15 * 60 * 1000 && !isStop) continue;

    const side = delta > 0 ? 'buy' : 'sell';
    const sellQty = side === 'sell'
      ? (isExit && Math.abs(delta) >= current * 0.99
          ? p.pos.qtyText
          : floorQty(Math.min(p.pos.qty, Math.abs(delta) / p.price), p.pos.qty))
      : null;
    if (side === 'sell' && !(Number(sellQty) > 0)) continue;

    const nextSeq = state.dryRun ? (drySeq += 1) : (state.persist.seq += 1);
    const clientOrderId = `mf1.${state.commit8}.${nextSeq}`;
    const orderRequest = side === 'buy'
      ? { client_order_id: clientOrderId, symbol: p.symbol, asset_class: 'crypto', side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: 'gtc' }
      : { client_order_id: clientOrderId, symbol: p.symbol, asset_class: 'crypto', side: 'sell', type: 'market', qty: sellQty, time_in_force: 'gtc' };
    if (state.dryRun) {
      console.log(`[${ts()}] DRY_RUN ${JSON.stringify(orderRequest)} (${p.reason})`);
      liveGross += side === 'buy' ? delta : -Number(sellQty) * p.price;
      continue;
    }
    // Persist incremented seq before POST so a crash mid-request never reuses a client_order_id.
    saveState(state.statePath, state.persist);
    stateDirty = false;
    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      state.persist.orders += 1;
      state.persist.lastOrderAt[p.symbol] = Date.now();
      if (p.tpCap > 0 && side === 'sell') state.persist.tpCapQty[p.symbol] = p.tpCap;
      const status = accepted.order?.status ?? 'accepted';
      if (status === 'filled' || Number(accepted.order?.filled_qty ?? 0) > 0) state.persist.fills += 1;
      liveGross += side === 'buy' ? delta : -Number(sellQty) * p.price;
      console.log(`[${ts()}] ${orderRequest.side} ${p.symbol} ${orderRequest.notional ? '$' + orderRequest.notional : orderRequest.qty} id=${clientOrderId} status=${status} filled_qty=${accepted.order?.filled_qty ?? '?'} (${p.reason})`);
      saveState(state.statePath, state.persist);
    } catch (err) {
      console.error(`[${ts()}] ${p.symbol} order refused: ${err.message}`);
    }
  }
  if (!state.dryRun && stateDirty) saveState(state.statePath, state.persist);
}

async function main() {
  const defaultStatePath = fileURLToPath(new URL('../bot-state.json', import.meta.url));
  const statePath = process.env.BOT_STATE_FILE?.trim() ? resolve(process.env.BOT_STATE_FILE.trim()) : defaultStatePath;
  const maxGrossFrac = clamp(Number(process.env.MAX_GROSS_FRAC ?? '0.12') || 0.12, 0.01, 0.20);
  const maxSymbolFrac = Math.min(maxGrossFrac, clamp(Number(process.env.MAX_SYMBOL_FRAC ?? '0.06') || 0.06, 0.01, 0.10));
  const maxDailyLossFrac = clamp(Number(process.env.MAX_DAILY_LOSS_FRAC ?? '0.02') || 0.02, 0.001, 0.50);
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    symbols: (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD').split(',').map((s) => s.trim()).filter(Boolean),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300),
    maxGrossFrac,
    maxSymbolFrac,
    maxDailyLossFrac,
    dryRun: process.env.DRY_RUN === '1',
    history: new Map(),
    historyAt: new Map(),
    statePath,
    persist: loadState(statePath),
  };
  if (!COMMIT8_RE.test(state.commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  console.log(`[${ts()}] Neiro Steady Crypto starting symbols=${state.symbols.join(',')} commit8=${state.commit8} grossCap=${state.maxGrossFrac} dryRun=${state.dryRun}`);
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${ts()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
