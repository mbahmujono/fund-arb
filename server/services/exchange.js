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

export function setApiKeys(keys) { apiKeys = keys; }
export function clearApiKeys() { apiKeys = null; }
export function getApiKeys() { return apiKeys; }
export function getCurrentState() { return currentState; }
export function addClient(res) { clients.add(res); }
export function removeClient(res) { clients.delete(res); }

function broadcast(data) {
    for (const res of clients) {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
}

// ── Instrument info & qty precision ───────────────────────────────────────
async function fetchInstrumentInfo() {
    const [bybitRes, binanceRes, fundingRes] = await Promise.allSettled([
        fetch(`${BYBIT_BASE}/v5/market/instruments-info?category=linear`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/exchangeInfo`).then(r => r.json()),
        fetch(`${BINANCE_BASE}/fapi/v1/fundingInfo`).then(r => r.json()),
    ]);

    if (bybitRes.status === 'fulfilled') {
        for (const i of bybitRes.value.result.list) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            instrumentInfo[i.symbol].bybitQtyStep = parseFloat(i.lotSizeFilter.qtyStep);
            instrumentInfo[i.symbol].bybitMinQty = parseFloat(i.lotSizeFilter.minOrderQty);
            instrumentInfo[i.symbol].bybitIntervalMin = parseInt(i.fundingInterval || 480);
        }
    }

    if (binanceRes.status === 'fulfilled') {
        for (const i of binanceRes.value.symbols) {
            if (!instrumentInfo[i.symbol]) instrumentInfo[i.symbol] = {};
            const lotSize = i.filters.find(f => f.filterType === 'LOT_SIZE');
            if (lotSize) {
                instrumentInfo[i.symbol].binanceQtyStep = parseFloat(lotSize.stepSize);
                instrumentInfo[i.symbol].binanceMinQty = parseFloat(lotSize.minQty);
            }
        }
    }

    if (fundingRes.status === 'fulfilled' && Array.isArray(fundingRes.value)) {
        for (const f of fundingRes.value) {
            binanceFundingIntervals[f.symbol] = parseInt(f.fundingIntervalHours ?? 8);
        }
    }
}

export function getQtyPrecision(symbol) {
    const info = instrumentInfo[symbol];
    if (!info) return { step: 1, min: 1, decimals: 0 };
    const step = Math.max(info.bybitQtyStep || 1, info.binanceQtyStep || 1);
    const min = Math.max(info.bybitMinQty || 1, info.binanceMinQty || 1);
    const decimals = step < 1 ? Math.ceil(-Math.log10(step)) : 0;
    return { step, min, decimals };
}

export function roundQty(qty, symbol) {
    const { step, min, decimals } = getQtyPrecision(symbol);
    const rounded = Math.floor(qty / step) * step;
    const fixed = parseFloat(rounded.toFixed(decimals));
    return Math.max(fixed, min);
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
        };
    }

    const binanceMap = {};
    for (const t of binanceRes.value) {
        if (!t.symbol.endsWith('USDT')) continue;
        binanceMap[t.symbol] = {
            rate: parseFloat(t.lastFundingRate) * 100,
            intervalH: binanceFundingIntervals[t.symbol] ?? 8,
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
        const opportunities = await fetchFundingRates();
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

        currentState = { balances, positions, opportunities, lastUpdated: new Date().toISOString() };
        broadcast(currentState);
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
