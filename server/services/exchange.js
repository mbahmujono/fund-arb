import { getBybitBalance, getBybitPositions, getBybitFundingIncome } from './bybit.js';
import { getBinanceBalance, getBinancePositions, getBinanceIncomeHistory } from './binance.js';
import db from '../db.js';

const BYBIT_BASE = 'https://api.bybit.com';
const BINANCE_BASE = 'https://fapi.binance.com';

// ── Instrument info cache (for qty precision) ─────────────────────────────
export const instrumentInfo = {};
const binanceFundingIntervals = {};

// ── SSE state ─────────────────────────────────────────────────────────────
let currentState = {
    balances: { bybitBalance: 0, binanceBalance: 0, totalBalance: 0 },
    positions: [],
    opportunities: [],
    lastUpdated: null,
};

let apiKeys = null;
let fetchInProgress = false;
const clients = new Set();
const cycleListeners = new Set();
// Rates for every symbol listed on both exchanges, tradable or not.
// The exit monitor needs rates for a symbol even after it stops being tradable.
let ratesBySymbol = {};
let instrumentInfoLoadedAt = 0;
const INSTRUMENT_REFRESH_MS = 60 * 60 * 1000; // pick up delistings / settling contracts hourly

export function setApiKeys(keys) { apiKeys = keys; }
export function clearApiKeys() { apiKeys = null; }
export function getApiKeys() { return apiKeys; }
export function getCurrentState() { return currentState; }
/** Merge extra fields (e.g. exit monitor status) into the broadcast state. */
export function patchState(patch) { currentState = { ...currentState, ...patch }; }
export function addClient(res) { clients.add(res); }
export function removeClient(res) { clients.delete(res); }
export function getRates(symbol) { return ratesBySymbol[symbol] || null; }
/** Run fn(state) after every fetch cycle. Returns an unsubscribe function. */
export function onCycle(fn) { cycleListeners.add(fn); return () => cycleListeners.delete(fn); }

function broadcast(data) {
    for (const res of clients) {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
}

// ── Instrument info & qty precision ───────────────────────────────────────
const num = (v) => (v === undefined || v === null || v === '' ? undefined : parseFloat(v));

export async function fetchInstrumentInfo() {
    const [bybitRes, binanceRes, fundingRes] = await Promise.allSettled([
        fetch(`${BYBIT_BASE}/v5/market/instruments-info?category=linear&limit=1000`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/exchangeInfo`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/fundingInfo`).then(r => r.json()),
    ]);

    if (bybitRes.status === 'fulfilled' && Array.isArray(bybitRes.value?.result?.list)) {
        for (const i of bybitRes.value.result.list) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            const info = instrumentInfo[i.symbol];
            info.bybitQtyStep = num(i.lotSizeFilter?.qtyStep);
            info.bybitMinQty = num(i.lotSizeFilter?.minOrderQty);
            info.bybitMaxMktQty = num(i.lotSizeFilter?.maxMktOrderQty) ?? num(i.lotSizeFilter?.maxOrderQty);
            info.bybitMinNotional = num(i.lotSizeFilter?.minNotionalValue);
            info.bybitTickSize = num(i.priceFilter?.tickSize);
            info.bybitIntervalMin = parseInt(i.fundingInterval || 480);
            info.bybitStatus = i.status; // 'Trading' when open
            info.bybitContractType = i.contractType; // 'LinearPerpetual'
        }
    }

    if (binanceRes.status === 'fulfilled' && Array.isArray(binanceRes.value?.symbols)) {
        for (const i of binanceRes.value.symbols) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            const info = instrumentInfo[i.symbol];
            const f = (t) => i.filters?.find(x => x.filterType === t);
            const lotSize = f('LOT_SIZE');
            const mktLot = f('MARKET_LOT_SIZE');
            const minNotional = f('MIN_NOTIONAL');
            const priceFilter = f('PRICE_FILTER');
            if (lotSize) {
                info.binanceQtyStep = num(lotSize.stepSize);
                info.binanceMinQty = num(lotSize.minQty);
            }
            if (mktLot) info.binanceMaxMktQty = num(mktLot.maxQty);
            if (minNotional) info.binanceMinNotional = num(minNotional.notional ?? minNotional.minNotional);
            if (priceFilter) info.binanceTickSize = num(priceFilter.tickSize);
            info.binanceStatus = i.status; // 'TRADING' when open
            info.binanceContractType = i.contractType; // 'PERPETUAL'
        }
    }

    if (fundingRes.status === 'fulfilled' && Array.isArray(fundingRes.value)) {
        for (const f of fundingRes.value) {
            binanceFundingIntervals[f.symbol] = parseInt(f.fundingIntervalHours ?? 8);
        }
    }

    if (bybitRes.status === 'fulfilled' && binanceRes.status === 'fulfilled') {
        instrumentInfoLoadedAt = Date.now();
    }
}

export function getQtyPrecision(symbol) {
    const info = instrumentInfo[symbol];
    if (!info) return { step: 1, min: 1, decimals: 0 };
    const step = Math.max(info.bybitQtyStep || 1, info.binanceQtyStep || 1);
    const min = Math.max(info.bybitMinQty || 1, info.binanceMinQty || 1);
    const decimals = decimalsOf(step);
    return { step, min, decimals };
}

function decimalsOf(step) {
    if (!step || step >= 1) return 0;
    const s = step.toString();
    if (s.includes('e-')) return parseInt(s.split('e-')[1]);
    return s.split('.')[1]?.length || 0;
}

export function roundQty(qty, symbol) {
    const { step, min, decimals } = getQtyPrecision(symbol);
    const rounded = Math.floor(qty / step + 1e-9) * step;
    const fixed = parseFloat(rounded.toFixed(decimals));
    return Math.max(fixed, min);
}

/**
 * Round a price to the exchange's own tick size. Ticks differ between Bybit and Binance.
 * mode: 'down' (buy limit), 'up' (sell limit) or 'nearest'.
 * Returns a string so it is sent exactly as formatted (no 1e-7 style numbers).
 */
export function roundPrice(price, symbol, exchange, mode = 'nearest') {
    const info = instrumentInfo[symbol] || {};
    const tick = exchange === 'bybit' ? info.bybitTickSize : info.binanceTickSize;
    if (!tick) {
        // Unknown tick: keep 8 significant digits rather than a fixed 4 decimals,
        // which turns low-priced coins into 0.0000.
        return Number(price.toPrecision(8)).toString();
    }
    const n = price / tick;
    const steps = mode === 'down' ? Math.floor(n + 1e-9) : mode === 'up' ? Math.ceil(n - 1e-9) : Math.round(n);
    return (steps * tick).toFixed(decimalsOf(tick));
}

/** True when the perpetual is open for trading on both exchanges. */
export function isTradable(symbol) {
    const info = instrumentInfo[symbol];
    if (!info) return false;
    const bybitOk = info.bybitStatus === undefined || info.bybitStatus === 'Trading';
    const binanceOk = info.binanceStatus === undefined || info.binanceStatus === 'TRADING';
    const binancePerp = info.binanceContractType === undefined || info.binanceContractType === 'PERPETUAL';
    return bybitOk && binanceOk && binancePerp;
}

/**
 * Check an order against both exchanges' rules BEFORE sending anything.
 * Returns { ok, problems: string[] }. An order that fails here would be rejected by
 * one exchange while the other one fills, which leaves a one-legged position.
 */
export function validateOrder(symbol, qty, price) {
    const problems = [];
    const info = instrumentInfo[symbol];
    if (!info) {
        return { ok: false, problems: [`No instrument info for ${symbol} — refusing to trade blind`] };
    }
    if (info.bybitStatus === undefined || info.binanceStatus === undefined) {
        problems.push(`${symbol} is not listed as a perpetual on both exchanges`);
    }
    if (info.bybitStatus !== undefined && info.bybitStatus !== 'Trading') {
        problems.push(`Bybit ${symbol} status is ${info.bybitStatus}, not Trading`);
    }
    if (info.binanceStatus !== undefined && info.binanceStatus !== 'TRADING') {
        problems.push(`Binance ${symbol} status is ${info.binanceStatus}, not TRADING`);
    }
    if (info.binanceContractType !== undefined && info.binanceContractType !== 'PERPETUAL') {
        problems.push(`Binance ${symbol} is a ${info.binanceContractType} contract, not PERPETUAL`);
    }

    const checkStep = (name, step) => {
        if (!step) return;
        const ratio = qty / step;
        if (Math.abs(ratio - Math.round(ratio)) > 1e-6) {
            problems.push(`Qty ${qty} is not a multiple of the ${name} step ${step}`);
        }
    };
    checkStep('Bybit', info.bybitQtyStep);
    checkStep('Binance', info.binanceQtyStep);

    if (info.bybitMinQty && qty < info.bybitMinQty) problems.push(`Qty ${qty} below Bybit minimum ${info.bybitMinQty}`);
    if (info.binanceMinQty && qty < info.binanceMinQty) problems.push(`Qty ${qty} below Binance minimum ${info.binanceMinQty}`);
    if (info.bybitMaxMktQty && qty > info.bybitMaxMktQty) problems.push(`Qty ${qty} above Bybit max market order ${info.bybitMaxMktQty}`);
    if (info.binanceMaxMktQty && qty > info.binanceMaxMktQty) problems.push(`Qty ${qty} above Binance max market order ${info.binanceMaxMktQty}`);

    const notional = qty * price;
    if (info.bybitMinNotional && notional < info.bybitMinNotional) {
        problems.push(`Notional $${notional.toFixed(2)} below Bybit minimum $${info.bybitMinNotional}`);
    }
    if (info.binanceMinNotional && notional < info.binanceMinNotional) {
        problems.push(`Notional $${notional.toFixed(2)} below Binance minimum $${info.binanceMinNotional}`);
    }

    return { ok: problems.length === 0, problems };
}

// ── Funding rates ─────────────────────────────────────────────────────────
async function fetchFundingRates() {
    const [bybitRes, binanceRes, fundingInfoRes] = await Promise.allSettled([
        fetch(`${BYBIT_BASE}/v5/market/tickers?category=linear`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/premiumIndex`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/fundingInfo`).then(r => r.json()),
    ]);

    // Refresh interval cache on every cycle — recovers from startup failures
    if (fundingInfoRes.status === 'fulfilled' && Array.isArray(fundingInfoRes.value)) {
        for (const f of fundingInfoRes.value) {
            binanceFundingIntervals[f.symbol] = parseInt(f.fundingIntervalHours ?? 8);
        }
    }

    if (bybitRes.status !== 'fulfilled' || binanceRes.status !== 'fulfilled') return [];

    const bybitMap = {};
    for (const t of bybitRes.value.result.list) {
        if (!t.symbol.endsWith('USDT')) continue;
        const info = instrumentInfo[t.symbol];
        bybitMap[t.symbol] = {
            rate: parseFloat(t.fundingRate) * 100,
            price: parseFloat(t.lastPrice),
            volume: parseFloat(t.turnover24h) / 1e6,
            intervalMin: parseInt(t.fundingIntervalHour) * 60 || info?.bybitIntervalMin || 480,
            nextFundingTime: parseInt(t.nextFundingTime || 0),
        };
    }

    const binanceMap = {};
    for (const t of binanceRes.value) {
        if (!t.symbol.endsWith('USDT')) continue;
        binanceMap[t.symbol] = {
            rate: parseFloat(t.lastFundingRate) * 100,
            intervalH: binanceFundingIntervals[t.symbol] ?? 8,
            nextFundingTime: parseInt(t.nextFundingTime || 0),
        };
    }

    const matched = [];
    for (const [symbol, bybit] of Object.entries(bybitMap)) {
        const bn = binanceMap[symbol];
        if (!bn) continue;

        const bybitIntervalH = bybit.intervalMin / 60;
        const bybitHourly = bybit.rate / bybitIntervalH;
        const binanceHourly = bn.rate / bn.intervalH;
        const hourlySpread = Math.abs(bybitHourly - binanceHourly);

        matched.push({
            symbol,
            pair: symbol.replace('USDT', '/USDT'),
            sym: symbol.charAt(0),
            bybitRate: bybit.rate,
            binanceRate: bn.rate,
            bybitIntervalH,
            binanceIntervalH: bn.intervalH,
            bybitHourly,
            binanceHourly,
            hourlySpread,
            spread: Math.abs(bybit.rate - bn.rate),
            apr: hourlySpread * 24 * 365,
            direction: bybitHourly > binanceHourly
                ? { bybit: 'SHORT', binance: 'LONG', label: 'Short BB → Long BN' }
                : { bybit: 'LONG', binance: 'SHORT', label: 'Short BN → Long BB' },
            price: bybit.price,
            volume: Math.round(bybit.volume),
            bybitNextFunding: bybit.nextFundingTime,
            binanceNextFunding: bn.nextFundingTime,
            tradable: isTradable(symbol),
        });
    }

    return matched.sort((a, b) => b.hourlySpread - a.hourlySpread);
}

// ── Account state (balances + positions) ──────────────────────────────────
async function fetchAccountState(keys) {
    const [bybitBalRes, binanceBalRes] = await Promise.allSettled([
        getBybitBalance(keys.bybitKey, keys.bybitSecret),
        getBinanceBalance(keys.binanceKey, keys.binanceSecret),
    ]);

    let bybitBalance = 0;
    if (bybitBalRes.status === 'fulfilled') {
        const bal = bybitBalRes.value;
        if (bal.list?.[0]) {
            const coin = bal.list[0].coin?.find(c => c.coin === 'USDT');
            bybitBalance = parseFloat(coin?.equity || coin?.walletBalance || 0);
        }
    }

    let binanceBalance = 0;
    if (binanceBalRes.status === 'fulfilled') {
        const usdt = binanceBalRes.value.find?.(b => b.asset === 'USDT');
        if (usdt) binanceBalance = parseFloat(usdt.balance || 0);
    }

    const balances = { bybitBalance, binanceBalance, totalBalance: bybitBalance + binanceBalance };

    const [bybitPosRes, binancePosRes] = await Promise.allSettled([
        getBybitPositions(keys.bybitKey, keys.bybitSecret),
        getBinancePositions(keys.binanceKey, keys.binanceSecret),
    ]);

    const bybitPos = bybitPosRes.status === 'fulfilled' ? bybitPosRes.value : [];
    const binancePos = binancePosRes.status === 'fulfilled' ? binancePosRes.value : [];

    const bybitMap = {};
    for (const p of bybitPos) {
        bybitMap[p.symbol] = {
            symbol: p.symbol,
            side: p.side === 'Buy' ? 'LONG' : 'SHORT',
            size: parseFloat(p.size),
            entryPrice: parseFloat(p.avgPrice),
            markPrice: parseFloat(p.markPrice),
            unrealisedPnl: parseFloat(p.unrealisedPnl),
            leverage: p.leverage,
            createdTime: parseInt(p.createdTime || 0),
        };
    }

    const binanceMap = {};
    for (const p of binancePos) {
        binanceMap[p.symbol] = {
            symbol: p.symbol,
            side: parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT',
            size: Math.abs(parseFloat(p.positionAmt)),
            entryPrice: parseFloat(p.entryPrice),
            markPrice: parseFloat(p.markPrice),
            unrealisedPnl: parseFloat(p.unRealizedProfit),
            leverage: p.leverage,
            notional: Math.abs(parseFloat(p.notional)),
            updateTime: parseInt(p.updateTime || 0),
        };
    }

    const allSymbols = new Set([...Object.keys(bybitMap), ...Object.keys(binanceMap)]);
    const mergedPositions = [];

    for (const symbol of allSymbols) {
        const bb = bybitMap[symbol];
        const bn = binanceMap[symbol];
        let bybitFunding = 0;
        let binanceFunding = 0;

        if (bb && bn) {
            // Use Bybit createdTime as open time; fallback 24h
            const posOpenTime = bb.createdTime > 0 ? bb.createdTime : Date.now() - 86400000;

            const [bbFundRes, bnFundRes] = await Promise.allSettled([
                getBybitFundingIncome(keys.bybitKey, keys.bybitSecret, symbol),
                getBinanceIncomeHistory(keys.binanceKey, keys.binanceSecret, symbol, 'FUNDING_FEE', 50),
            ]);

            if (bbFundRes.status === 'fulfilled') {
                bybitFunding = bbFundRes.value
                    .filter(f => parseInt(f.time) >= posOpenTime)
                    .reduce((s, f) => s + f.amount, 0);
            }
            if (bnFundRes.status === 'fulfilled') {
                binanceFunding = bnFundRes.value
                    .filter(f => parseInt(f.time) >= posOpenTime)
                    .reduce((s, f) => s + parseFloat(f.income || 0), 0);
            }
        }

        mergedPositions.push({
            symbol,
            pair: symbol.replace('USDT', '/USDT'),
            isDeltaNeutral: !!(bb && bn),
            bybit: bb || null,
            binance: bn || null,
            combinedPnl: (bb?.unrealisedPnl || 0) + (bn?.unrealisedPnl || 0),
            bybitFunding,
            binanceFunding,
            totalFunding: bybitFunding + binanceFunding,
            notional: bn?.notional || (bb ? bb.size * bb.markPrice : 0),
        });
    }

    return { balances, positions: mergedPositions };
}

// ── Fetch cycle ───────────────────────────────────────────────────────────
export async function runFetchCycle() {
    if (fetchInProgress) return;
    fetchInProgress = true;

    try {
        if (Date.now() - instrumentInfoLoadedAt > INSTRUMENT_REFRESH_MS) {
            await fetchInstrumentInfo().catch(err => console.error('Exchange service: instrument refresh failed:', err.message));
        }

        const allRates = await fetchFundingRates();
        if (allRates.length > 0) {
            ratesBySymbol = Object.fromEntries(allRates.map(r => [r.symbol, r]));
        }
        // Symbols that are delisting, settling or halted on either side often show the
        // biggest "spreads" — and one leg will be rejected. Keep them off the list.
        const opportunities = allRates.filter(r => r.tradable);
        let { balances, positions } = currentState;

        if (apiKeys) {
            try {
                const account = await fetchAccountState(apiKeys);
                balances = account.balances;
                positions = account.positions;
            } catch (err) {
                console.error('Exchange service: account fetch failed:', err.message);
            }
        }

        currentState = { ...currentState, balances, positions, opportunities, lastUpdated: new Date().toISOString() };
        broadcast(currentState);

        for (const fn of cycleListeners) {
            try { await fn(currentState); } catch (err) { console.error('Exchange service: cycle listener error:', err.message); }
        }
    } catch (err) {
        console.error('Exchange service: fetch cycle error:', err.message);
    } finally {
        fetchInProgress = false;
    }
}

// ── Startup ───────────────────────────────────────────────────────────────
export async function startExchangeService() {
    // Load API keys from DB on startup
    try {
        const rows = db.prepare(
            'SELECT key, value FROM settings WHERE key IN (?, ?, ?, ?)'
        ).all('bybit_key', 'bybit_secret', 'binance_key', 'binance_secret');

        const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
        if (m.bybit_key && m.bybit_secret && m.binance_key && m.binance_secret) {
            apiKeys = {
                bybitKey: m.bybit_key,
                bybitSecret: m.bybit_secret,
                binanceKey: m.binance_key,
                binanceSecret: m.binance_secret,
            };
            console.log('Exchange service: API keys loaded from DB');
        }
    } catch (err) {
        console.warn('Exchange service: could not load API keys:', err.message);
    }

    await fetchInstrumentInfo();
    console.log('Exchange service: instrument info loaded');

    await runFetchCycle();
    setInterval(runFetchCycle, 10000);
    console.log('Exchange service: started (10s interval)');
}
